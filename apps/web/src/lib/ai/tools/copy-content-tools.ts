import { ASSISTANT_DEFAULT_UNAVAILABLE, type AssistantEnvironmentRecovery, type ReachableEnvironment } from '@pagespace/lib/drive-envs/env-contract';
/**
 * `copy_content` — move bytes the agent ALREADY has, without re-emitting them.
 *
 * Every other write verb takes its content as a model-emitted string, so moving
 * a file the agent just built in the sandbox into a page costs a full
 * re-transcription of every byte: expensive, and lossy in the way models are
 * lossy — paraphrased prose, dropped blank lines, reflowed whitespace.
 *
 * This tool names a SOURCE and a DESTINATION and moves the bytes server-side.
 * It is deliberately thin: every arm delegates to the function that already
 * owns that operation (`replaceLines`/`insertLines` for line edits,
 * `applyPageMutation` for the write, `readSandboxFileForCopy`/`writeSandboxFile`
 * for the sandbox). The value is in what it does NOT do — no transcription, no
 * conversion, no truncation.
 *
 * TWO KINDS OF BYTES move through it. Text — a page's content, or a sandbox text
 * file bound for a page — goes through the line machinery and the 1 MiB text
 * cap. A REAL FILE — an uploaded FILE page copied into the sandbox, a sandbox
 * file copied to another sandbox file, or one filed into the drive as a new FILE
 * page — moves as raw bytes, never decoded, under the sandbox runner's binary
 * cap. An agent asked to work on a scanned PDF needs the PDF, not the text
 * extraction found in it.
 *
 * Sources are RE-READ at execute time rather than addressed by a prior tool
 * result. That matches how this codebase already handles stale context:
 * `tool-result-eliding.ts` drops old outputs and tells the model to call the
 * tool again. Anything ephemeral (a command's stdout) the agent redirects to a
 * file first, which is a thing it can already do.
 *
 * Each FILE side runs on the conversation's own machine unless it names another
 * with `environmentId`, resolved and refused exactly as `bash`'s is (#3319).
 *
 * Everything is injected so the whole surface is unit-testable with no DB, no
 * network and no sandbox.
 */
import { tool } from 'ai';
import { z } from 'zod';
import {
  LineRangeError,
  canonicalizeForLineEditing,
  projectLines,
  replaceLines,
  insertLines,
  type LineEditResult,
} from '@/lib/editor/line-edit';
import { insertAtAnchor } from '@/lib/editor/text-edit';
import { computeCompactLineDiff } from '@pagespace/lib/utils/compact-line-diff';
import { isRawTextPage, describeContentModeMismatch } from '../core/page-serializer';
import { looksLikeHtmlDocument } from '@/lib/editor/line-breaks';
import { isSheetType } from '@pagespace/lib/sheets/sheet';
import { PageType } from '@pagespace/lib/utils/enums';
import { environmentIdSchema } from '@pagespace/lib/services/sandbox/environment-directory';
import { toModelOutputForCopyContent } from './copy-content-model-output';
import { resolveOrThrowPageId } from './page-context-defaults';
import type { ToolExecutionContext } from '../core/types';

/**
 * Mirrors `MAX_WRITE_BYTES` in the sandbox runner. Duplicated rather than
 * imported because this module must not pull in the sandbox package; the two
 * are pinned equal by a test, since a silent drift would mean the tool accepts
 * a source the runner then refuses (or vice versa).
 */
export const MAX_COPY_BYTES = 1024 * 1024;

/**
 * One overall time budget for a copy_content call, split across its steps
 * (fetch, sandbox write or read, processor store). Mirrors the sandbox runner's
 * `SANDBOX_MAX_TIMEOUT_MS` — the ceiling `bash` uses, sized so a single tool
 * call leaves room for the rest of the turn inside the chat route's 300 s — and
 * is pinned equal to it by a test. Every step is handed the same `deadlineAt`,
 * so the call always answers with a clean timeout before the route is killed.
 */
export const COPY_CONTENT_DEADLINE_MS = 200_000;

/** Longest path this tool will accept, matching the sandbox tools. */
export const MAX_COPY_PATH_LENGTH = 1024;

/** The page shape this tool needs. A subset of the repository row. */
export interface CopyPageRecord {
  id: string;
  title: string;
  type: string;
  contentMode: string | null;
  content: string | null;
  driveId: string;
  revision?: number | null;
  /** FILE pages: where the original bytes live (the content hash), and their size. */
  filePath?: string | null;
  fileSize?: number | null;
}

/** The machine a sandbox step resolved to, as the SERVER names it. Absent when none was resolved. */
type AtEnvironment = { environment?: { id: string; label: string } };

/** A sandbox step's failure: a sentence for the agent, and what it needs to recover. */
type DepFailure = AtEnvironment & {
  success: false;
  error: string;
  reason?: string;
  recovery?: AssistantEnvironmentRecovery;
  reachableEnvironments?: readonly ReachableEnvironment[];
  retryAfter?: number;
  /** `local_approval_required` only: what `request_env_approval` takes. */
  challengeId?: string;
  envId?: string;
};

/** What every sandbox step is told: who asks, and which machine (omitted = the conversation's own). */
interface SandboxStep {
  environmentId?: string;
  context: ToolExecutionContext;
}

export interface CopyContentDeps {
  /** Page reads/writes — all injected, so the factory imports no DB. */
  findPage: (pageId: string) => Promise<CopyPageRecord | null>;
  canViewPage: (context: ToolExecutionContext, pageId: string) => Promise<boolean>;
  canEditPage: (context: ToolExecutionContext, pageId: string) => Promise<boolean>;
  writePageContent: (args: {
    page: CopyPageRecord;
    newContent: string;
    context: ToolExecutionContext;
    metadata: Record<string, unknown>;
  }) => Promise<void>;

  /** Sandbox file IO. `readFile` MUST be the verbatim copy read, not readFile's. */
  readSandboxFile: (args: SandboxStep & {
    path: string;
  }) => Promise<({ success: true; content: string; bytes: number } & AtEnvironment) | DepFailure>;
  writeSandboxFile: (args: SandboxStep & {
    path: string;
    content: string;
  }) => Promise<({ success: true; bytesWritten: number } & AtEnvironment) | DepFailure>;

  /**
   * The ORIGINAL bytes of an uploaded FILE page, from storage. Called only
   * after `canViewPage` passed for that page. `release` frees the bytes'
   * reservation in the server's in-flight copy budget; the tool calls it once
   * they have been written onward.
   *
   * Every binary step below takes the call's one `deadlineAt` (epoch ms).
   */
  fetchFileOriginal: (args: {
    page: CopyPageRecord;
    deadlineAt: number;
    context: ToolExecutionContext;
  }) => Promise<{ success: true; bytes: Uint8Array; release: () => void } | DepFailure>;
  /** Raw-byte sandbox write (temp file + rename), under the binary cap. */
  writeSandboxBinaryFile: (args: SandboxStep & {
    path: string;
    content: Uint8Array;
    deadlineAt: number;
  }) => Promise<({ success: true; bytesWritten: number } & AtEnvironment) | DepFailure>;
  /** Raw-byte sandbox read, refused above the binary cap (and `maxBytes`, when given); `release` as above. */
  readSandboxBinaryFile: (args: SandboxStep & {
    path: string;
    maxBytes?: number;
    deadlineAt: number;
  }) => Promise<({ success: true; content: Uint8Array; release: () => void } & AtEnvironment) | DepFailure>;
  /** One sandbox file to another on the SAME machine — no bytes through the server. */
  copySandboxFile: (args: SandboxStep & {
    fromPath: string;
    toPath: string;
    deadlineAt: number;
  }) => Promise<({ success: true; bytesWritten: number } & AtEnvironment) | DepFailure>;
  /**
   * The per-file limit of the plan that pays for `driveId`'s storage, in bytes,
   * or null when it cannot be resolved (then nothing is filed).
   */
  resolveMaxFileSize: (args: { driveId: string; context: ToolExecutionContext }) => Promise<number | null>;
  /**
   * File `content` into the drive as a new FILE page under `parent`: storage
   * quota, blocklist, the original stored through the processor, the rows,
   * the storage charge and the processor job. Edit access on `parent` is
   * already checked.
   */
  createFilePage: (args: {
    parent: CopyPageRecord;
    title: string;
    path: string;
    content: Uint8Array;
    deadlineAt: number;
    context: ToolExecutionContext;
  }) => Promise<
    | { success: true; pageId: string; driveId: string; mimeType: string }
    | { success: false; error: string; message: string }
  >;

  /**
   * The per-agent sandbox switch, checked AT CALL TIME.
   *
   * `filterToolsForSandboxEnablement` strips sandbox tools by NAME, and
   * `pages.sandboxEnabled` is read once when the tool set is assembled. This
   * tool is registered as a workspace tool (its page→page arm touches no
   * sandbox and must work on every deployment), so it survives that filter —
   * which would make it a way around the switch for an agent whose sandbox
   * access is off. Adding it to SANDBOX_TOOL_NAMES is not an option: that would
   * strip the page→page arm from every agent, since the switch defaults off.
   * So the check moves here, and applies to the file arms only.
   */
  isSandboxEnabledForContext: (context: ToolExecutionContext) => Promise<boolean>;

  /** The clock the call's deadline is read on. Defaults to `Date.now`. */
  now?: () => number;
}

const SIDE_KIND = z.enum(['page', 'file']);
const DESTINATION_KIND = z.enum(['page', 'file', 'new_file_page']);

/** Longest title a filed page may take. */
export const MAX_NEW_FILE_TITLE_LENGTH = 255;

const ENVIRONMENT_ID_HELP =
  "Omit to use this conversation's current machine. For another machine, copy the opaque id from list_environments.";

export const copyFromSchema = z
  .object({
    kind: SIDE_KIND.describe('"page" to copy from a workspace page, "file" from a sandbox file.'),
    pageId: z
      .string()
      .optional()
      .describe('kind=page: the source page. Omit to use the page currently in view.'),
    path: z.string().min(1).max(MAX_COPY_PATH_LENGTH).optional().describe('kind=file: the sandbox path.'),
    environmentId: environmentIdSchema.optional().describe(`kind=file: the machine the file is on. ${ENVIRONMENT_ID_HELP}`),
    lineStart: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        'kind=page: first line to copy, 1-based. These are the SAME line numbers read_page showed you.'
      ),
    lineEnd: z.number().int().min(1).optional().describe('kind=page: last line to copy, inclusive.'),
  })
  .strict();

export const copyToSchema = z
  .object({
    kind: DESTINATION_KIND.describe(
      '"page" to write into a workspace page, "file" into a sandbox file, "new_file_page" to file a sandbox file into the drive as a new uploaded-file (FILE) page.'
    ),
    pageId: z
      .string()
      .optional()
      .describe('kind=page: the destination page. Omit to use the page currently in view.'),
    path: z.string().min(1).max(MAX_COPY_PATH_LENGTH).optional().describe('kind=file: the sandbox path. Overwrites.'),
    environmentId: environmentIdSchema
      .optional()
      .describe(`kind=file: the machine to write to. ${ENVIRONMENT_ID_HELP} kind=new_file_page: the same as from.environmentId.`),
    parentId: z
      .string()
      .min(1)
      .optional()
      .describe('kind=new_file_page: the page (usually a folder) the new FILE page goes under.'),
    title: z
      .string()
      .trim()
      .min(1)
      .max(MAX_NEW_FILE_TITLE_LENGTH)
      .optional()
      .describe('kind=new_file_page: the new page\'s title, which is also its download name — include the extension (e.g. "Exhibit A.png").'),
    mode: z
      .enum(['replace', 'replaceLines', 'insertAfter', 'append'])
      .optional()
      .describe(
        'kind=page: replace = whole page; replaceLines = the startLine..endLine range; insertAfter = after the anchor line; append = at the end.'
      ),
    startLine: z.number().int().min(1).optional().describe('mode=replaceLines: first line to replace.'),
    endLine: z.number().int().min(1).optional().describe('mode=replaceLines: last line, inclusive.'),
    anchor: z
      .string()
      .min(1)
      .optional()
      .describe('mode=insertAfter: text identifying the line to insert next to.'),
    position: z
      .enum(['before', 'after'])
      .optional()
      .describe('mode=insertAfter: which side of the anchor line. Defaults to after.'),
    expectedTotalLines: z
      .number()
      .int()
      // A page always projects to at least one line, so 0 could only ever be a
      // guaranteed staleness failure.
      .min(1)
      .optional()
      .describe(
        'mode=replaceLines: the line count you last read. The edit is refused if the page has changed since.'
      ),
  })
  .strict();

export const copyContentInputSchema = z
  .object({ from: copyFromSchema, to: copyToSchema })
  .strict()
  .superRefine((value, ctx) => {
    const require = (cond: boolean, path: (string | number)[], message: string) => {
      if (!cond) ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    };

    if (value.from.kind === 'file') {
      require(!!value.from.path, ['from', 'path'], 'from.path is required when from.kind is "file".');
      require(
        value.from.lineStart === undefined && value.from.lineEnd === undefined,
        ['from', 'lineStart'],
        'Line ranges apply to pages, not files. Copy the whole file, or narrow it in the sandbox first.'
      );
    } else {
      require(
        value.from.environmentId === undefined,
        ['from', 'environmentId'],
        'from.environmentId applies to file sources only; a page is not on a machine.'
      );
    }
    if (value.from.lineStart !== undefined && value.from.lineEnd !== undefined) {
      require(
        value.from.lineEnd >= value.from.lineStart,
        ['from', 'lineEnd'],
        'from.lineEnd must be >= from.lineStart.'
      );
    }

    // Fields that belong to one destination kind. Accepting one and ignoring it
    // is the thing these rules exist to prevent.
    if (value.to.kind !== 'new_file_page') {
      for (const field of ['parentId', 'title'] as const) {
        require(
          value.to[field] === undefined,
          ['to', field],
          `to.${field} applies to new_file_page destinations only.`
        );
      }
    }

    if (value.to.kind === 'new_file_page') {
      require(
        value.from.kind === 'file',
        ['from', 'kind'],
        'new_file_page files a sandbox file into the drive, so from.kind must be "file".'
      );
      require(!!value.to.parentId, ['to', 'parentId'], 'to.parentId is required when to.kind is "new_file_page".');
      require(!!value.to.title, ['to', 'title'], 'to.title is required when to.kind is "new_file_page".');
      for (const field of ['pageId', 'path', 'mode', 'startLine', 'endLine', 'anchor', 'position', 'expectedTotalLines'] as const) {
        require(
          value.to[field] === undefined,
          ['to', field],
          `to.${field} does not apply to a new_file_page destination; it always creates a new page from the whole file.`
        );
      }
      require(
        !value.to.environmentId || !value.from.environmentId || value.to.environmentId === value.from.environmentId,
        ['to', 'environmentId'],
        'The file is on one machine: from.environmentId and to.environmentId must match. Give only from.environmentId.'
      );
    } else if (value.to.kind === 'file') {
      require(!!value.to.path, ['to', 'path'], 'to.path is required when to.kind is "file".');
      // Every page-only field, not just `mode`. Accepting a field and then
      // ignoring it is the thing this rule exists to prevent, so it has to
      // cover all of them or it only pretends to.
      for (const field of ['mode', 'startLine', 'endLine', 'anchor', 'expectedTotalLines'] as const) {
        require(
          value.to[field] === undefined,
          ['to', field],
          `to.${field} applies to page destinations only; a file destination is always a whole-file write.`
        );
      }
    } else {
      require(!!value.to.mode, ['to', 'mode'], 'to.mode is required when to.kind is "page".');
      require(
        value.to.environmentId === undefined,
        ['to', 'environmentId'],
        'to.environmentId applies to file destinations only; a page is not on a machine.'
      );
      if (value.to.mode === 'replaceLines') {
        require(value.to.startLine !== undefined, ['to', 'startLine'], 'mode "replaceLines" needs startLine.');
        if (value.to.startLine !== undefined && value.to.endLine !== undefined) {
          require(
            value.to.endLine >= value.to.startLine,
            ['to', 'endLine'],
            'to.endLine must be >= to.startLine.'
          );
        }
      }
      if (value.to.mode === 'insertAfter') {
        require(!!value.to.anchor, ['to', 'anchor'], 'mode "insertAfter" needs anchor.');
      }
      // Accepting a staleness guard and then ignoring it is worse than not
      // offering one — most of all on `replace`, which overwrites the whole
      // page. Only replaceLines threads it through, so only replaceLines takes
      // it.
      if (value.to.mode !== 'replaceLines') {
        require(
          value.to.expectedTotalLines === undefined,
          ['to', 'expectedTotalLines'],
          'expectedTotalLines only applies to mode "replaceLines"; it would be ignored here.'
        );
      }
    }
  });

type CopyFrom = z.infer<typeof copyFromSchema>;
type CopyTo = z.infer<typeof copyToSchema>;

interface ResolvedSource extends AtEnvironment {
  bytes: string;
  /** How the source is described back to the caller and in activity metadata. */
  label: string;
  /**
   * What the copied bytes are. A sandbox file is always raw text; a page is
   * classified by `contentShapeOf`.
   */
  shape: ContentShape;
}

/**
 * A real file's bytes, moved as-is. Never line-projected, never decoded, never
 * written into a page — the type keeps it out of `writeToPage`.
 */
interface BinarySource extends AtEnvironment {
  binary: Uint8Array;
  label: string;
  /** Frees the bytes' reservation in the in-flight copy budget. */
  release: () => void;
}

type Refusal = { success: false; error: string; message: string; [key: string]: unknown };

/**
 * A copy that landed. The fields differ per arm — page vs file, insertion vs
 * replace — and both the tests and RichDiffRenderer read them by name, so the
 * shape stays open. What is pinned is what every arm owes a caller: the
 * discriminant, and a sentence a human can read.
 */
type Success = { success: true; message: string; [key: string]: unknown };

/** Every value the two write arms can return. */
type CopyResult = Success | Refusal;

function refuse(error: string, message: string, extra: Record<string, unknown> = {}): Refusal {
  return { success: false, error, message, ...extra };
}

/** Where a step ran, for its result: a wrong target must read as a wrong target. */
function at({ environment }: AtEnvironment): AtEnvironment {
  return environment ? { environment } : {};
}

function refuseSandbox(error: string, failure: DepFailure): Refusal {
  // The conversation's own machine is unavailable: say why and where it could move, as bash does.
  if (failure.reachableEnvironments) {
    const { reason, recovery, reachableEnvironments } = failure;
    return refuse(recovery ? failure.error : error, failure.error, { ...(reason && { reason }), ...(recovery && { recovery }), reachableEnvironments, ...at(failure) });
  }
  if (failure.reason === ASSISTANT_DEFAULT_UNAVAILABLE && failure.recovery) {
    return refuse(failure.error, failure.error, { reason: failure.reason, recovery: failure.recovery });
  }
  return refuse(error, failure.error, {
    ...(failure.retryAfter ? { retryAfter: failure.retryAfter } : {}),
    // A person's computer is waiting for its owner: the ids are how the agent asks them.
    ...(failure.challengeId ? { reason: failure.reason, challengeId: failure.challengeId, envId: failure.envId } : {}),
    ...at(failure),
  });
}

/**
 * What the bytes of a page ARE: raw text, HTML, or not yet determinable.
 *
 * ONE classifier, used for the source and the destination alike. Round 2 gave
 * the two sides different rules — the destination sniffed its stored content
 * while the source went on `contentMode` alone — and the asymmetry broke the
 * two most ordinary copies there are: an HTML page into a freshly created
 * (empty) page, and a page into a sibling of the very shape the sniffing was
 * added for. Whatever the rule is, both sides have to be asked the same
 * question.
 *
 * `unknown` is the load-bearing case. An empty page has no content to conflict
 * with, so it is compatible with anything; treating "no evidence" as "HTML"
 * is what refused the create_page -> copy_content flow.
 *
 * The content vote is DOCUMENT-only, matching `describeContentModeMismatch`
 * exactly. Everything predates contentMode defaulting to markdown, so a large
 * population of html-mode DOCUMENTs actually hold markdown or JSON (#2463) and
 * their real format is only knowable by looking. Other html-typed pages are not
 * in that population: a CANVAS genuinely is an HTML document, and
 * `looksLikeHtmlDocument` would not recognize one anyway — it keys on block
 * tags and knows nothing of `<!DOCTYPE>`, `<html>` or `<body>`.
 */
type ContentShape = 'raw' | 'html' | 'unknown';

function contentShapeOf(page: CopyPageRecord): ContentShape {
  // markdown-mode documents and CODE pages: raw by declaration.
  if (isRawTextPage(page)) return 'raw';
  // A FILE page holds extracted PLAINTEXT while the row keeps the schema
  // default contentMode 'html'. `describeContentModeMismatch` says the same.
  if (page.type === PageType.FILE) return 'raw';
  // Not a DOCUMENT, not raw-by-declaration: an html-typed page that means it.
  if (page.type !== PageType.DOCUMENT) return 'html';

  const content = page.content ?? '';
  if (content.trim() === '') return 'unknown';
  return looksLikeHtmlDocument(content) ? 'html' : 'raw';
}

/** Two shapes conflict only when both are known and they differ. */
function shapesConflict(source: ContentShape, destination: ContentShape): boolean {
  return source !== 'unknown' && destination !== 'unknown' && source !== destination;
}

/**
 * Page types whose `content` holds structured records rather than editable
 * text. Copying bytes into (or out of) one of these is never meaningful.
 */
const STRUCTURED_PAGE_TYPES: ReadonlySet<string> = new Set<string>([
  PageType.CHANNEL,
  PageType.TASK_LIST,
  PageType.FOLDER,
  PageType.AI_CHAT,
]);

/** Page types whose content is not line-addressable text. */
function rejectNonTextPage(page: CopyPageRecord, side: 'source' | 'destination'): Refusal | null {
  if (isSheetType(page.type as PageType)) {
    return refuse(
      'Sheets are not line-addressable',
      side === 'source'
        ? `"${page.title}" is a sheet. Its content is rows, not lines, so it cannot be copied byte-for-byte. Use read_sheet to read it.`
        : `"${page.title}" is a sheet. Use edit_sheet_cells to write cells; a byte-for-byte copy has no meaning for rows.`,
      { pageId: page.id, type: page.type }
    );
  }
  // FOLDER and AI_CHAT are seeded with structured JSON by create_page
  // (`{"children":[]}` / `{"messages":[]}`), so writing text over them destroys
  // the page rather than editing it — and reading one dumps that raw JSON into
  // the destination. CANVAS is deliberately absent: it genuinely is an HTML
  // page.
  if (STRUCTURED_PAGE_TYPES.has(page.type)) {
    return refuse(
      'Not a text page',
      `"${page.title}" is a ${page.type}, whose content is structured records rather than text. There is nothing to copy byte-for-byte.`,
      { pageId: page.id, type: page.type }
    );
  }
  return null;
}

export function createCopyContentTools(deps: CopyContentDeps) {
  const readContext = (options: unknown): ToolExecutionContext | undefined =>
    (options as { experimental_context?: ToolExecutionContext })?.experimental_context;
  const now = deps.now ?? Date.now;

  /** Refused between steps once the call's one deadline has passed. */
  const timedOut = (): Refusal =>
    refuse(
      'Copy timed out',
      `The copy did not finish within ${COPY_CONTENT_DEADLINE_MS / 1000} s and was stopped; nothing was written under the destination name. Retry, or copy a smaller file.`
    );

  const sandboxOff = (what: 'reach' | 'write', instead: string): Refusal =>
    refuse(
      'Sandbox access is off for this agent',
      `This agent cannot ${what} sandbox files. Enable sandbox access in the agent's settings, or ${instead}.`
    );

  /** Zero bytes is the limit case of the truncation this tool refuses to do: it would empty the destination. */
  const emptySource = (label: string): Refusal =>
    refuse('Source is empty', `${label} is empty, so there is nothing to copy.`, { sourceBytes: 0 });

  /**
   * The source, as text — or, for an uploaded FILE page copied WHOLE into a
   * sandbox file, as the real file's bytes. A FILE page narrowed by a line
   * range, or bound for a page, is a selection from its extracted text.
   */
  async function resolveSource(
    from: CopyFrom,
    to: CopyTo,
    deadlineAt: number,
    context: ToolExecutionContext
  ): Promise<ResolvedSource | BinarySource | Refusal> {
    if (from.kind === 'file') {
      if (!(await deps.isSandboxEnabledForContext(context))) return sandboxOff('reach', 'copy from a page instead');
      const read = await deps.readSandboxFile({ path: from.path as string, environmentId: from.environmentId, context });
      if (!read.success) return refuseSandbox('Could not read the source file', read);
      return { bytes: read.content, label: `file:${from.path}`, shape: 'raw', ...at(read) };
    }

    const pageId = resolveOrThrowPageId(from.pageId, context);
    const page = await deps.findPage(pageId);
    if (!page) return refuse('Source page not found', `No page with ID "${pageId}".`);
    if (!(await deps.canViewPage(context, page.id))) {
      return refuse('Insufficient permissions', `You do not have access to read page "${page.id}".`);
    }

    const wholeFile = from.lineStart === undefined && from.lineEnd === undefined;
    if (to.kind === 'file' && page.type === PageType.FILE && wholeFile) {
      if (!(await deps.isSandboxEnabledForContext(context))) return sandboxOff('write', 'copy into a page instead');
      if (!page.filePath) {
        return refuse(
          'No stored file',
          `"${page.title}" has no stored file to copy — the upload may not have finished.`,
          { pageId: page.id }
        );
      }
      const fetched = await deps.fetchFileOriginal({ page, deadlineAt, context });
      if (!fetched.success) return refuse('Could not read the source file', fetched.error, { pageId: page.id });
      return { binary: fetched.bytes, label: `page:${page.id} (the original file)`, release: fetched.release };
    }

    const rejected = rejectNonTextPage(page, 'source');
    if (rejected) return rejected;

    // The SAME projection read_page shows, so a range copied from a fresh read
    // addresses the same lines the agent saw.
    const sourceShape = contentShapeOf(page);
    // 'unknown' means an empty page — nothing to line-break either way.
    const serialized = canonicalizeForLineEditing(page.content, sourceShape !== 'html');
    const allLines = serialized.split('\n');
    const totalLines = allLines.length;

    if (from.lineStart === undefined && from.lineEnd === undefined) {
      return { bytes: serialized, label: `page:${page.id}`, shape: sourceShape };
    }

    const start = from.lineStart ?? 1;
    if (start > totalLines) {
      return refuse(
        'Line range is past the end of the source',
        `"${page.title}" has ${totalLines} line${totalLines === 1 ? '' : 's'}, so line ${start} does not exist.`,
        { totalLines }
      );
    }
    const end = from.lineEnd !== undefined ? Math.min(from.lineEnd, totalLines) : totalLines;
    return {
      bytes: allLines.slice(start - 1, end).join('\n'),
      label: `page:${page.id} lines ${start}-${end}`,
      shape: sourceShape,
    };
  }

  async function writeToPage(
    to: CopyTo,
    source: ResolvedSource,
    context: ToolExecutionContext
  ): Promise<CopyResult> {
    const pageId = resolveOrThrowPageId(to.pageId, context);
    const page = await deps.findPage(pageId);
    if (!page) return refuse('Destination page not found', `No page with ID "${pageId}".`);
    // Permission FIRST: every refusal below names the page's title or type, so
    // running them ahead of the check would tell a caller without edit access
    // what the page is.
    if (!(await deps.canEditPage(context, page.id))) {
      return refuse('Insufficient permissions', 'You do not have edit access to this page.');
    }
    if (page.type === PageType.FILE) {
      return refuse(
        'Cannot write to FILE pages',
        'This is an uploaded file; its content is managed by the system. Create a document page instead.',
        { pageId: page.id }
      );
    }
    const rejected = rejectNonTextPage(page, 'destination');
    if (rejected) return rejected;
    // Byte-for-byte means byte-for-byte: this tool converts nothing. Raw text
    // written into an html-mode document renders as literal characters, which
    // is exactly the "literal garbage, not formatting" the writing-documents
    // skill tells agents to avoid — so refuse rather than produce it.
    const destShape = contentShapeOf(page);
    // The line projection follows the page's DECLARED mode, unchanged — only the
    // compatibility gate consults the sniffed shape.
    const destIsRawText = isRawTextPage(page);
    if (shapesConflict(source.shape, destShape)) {
      return refuse(
        'Content mode mismatch',
        `The source is ${source.shape === 'raw' ? 'raw text (markdown, code, or a file)' : 'HTML'} but "${page.title}" holds ` +
          `${destShape === 'raw' ? 'raw text' : 'HTML'}. copy_content never converts between them — ` +
          `writing one into the other produces literal characters, not formatting. ` +
          `Create a page with the matching mode (create_page defaults to markdown) and copy into that.`,
        {
          pageId: page.id,
          sourceShape: source.shape,
          destinationShape: destShape,
          destinationContentMode: page.contentMode ?? 'html',
        }
      );
    }

    const lineCount = projectLines(page.content, destIsRawText).length;
    let edit: LineEditResult;
    let anchorLine: number | null = null;
    try {
      switch (to.mode) {
        case 'replace':
          edit = replaceLines({
            content: page.content,
            startLine: 1,
            endLine: lineCount,
            replacement: source.bytes,
            isRawText: destIsRawText,
          });
          break;
        case 'replaceLines':
          edit = replaceLines({
            content: page.content,
            startLine: to.startLine as number,
            endLine: to.endLine ?? (to.startLine as number),
            replacement: source.bytes,
            isRawText: destIsRawText,
            expectedTotalLines: to.expectedTotalLines,
          });
          break;
        case 'append': {
          // insertLines clamps to one past the last line, so "the end" needs no
          // separate primitive — but a trailing newline projects as a final
          // EMPTY line, and inserting after that empty line yields a blank line
          // between the old content and the copy ('a\n' -> 'a\n\n<copy>').
          // Empty content is the same trap: it projects as one empty line, so
          // a copy into an empty page would start with a blank line. Insert
          // BEFORE that trailing empty line instead, which keeps the document's
          // terminal newline exactly where it was.
          const destLines = projectLines(page.content, destIsRawText);
          const endsWithBlank = destLines[destLines.length - 1] === '';
          edit = insertLines({
            content: page.content,
            startLine: endsWithBlank ? destLines.length : destLines.length + 1,
            insertion: source.bytes,
            isRawText: destIsRawText,
          });
          break;
        }
        case 'insertAfter': {
          // insertAtAnchor, NOT a hand-rolled findIndex + insertLines. On an
          // html page it snaps to the block boundary, so the copy lands outside
          // the anchor's element instead of nested inside it — hand-rolling the
          // index produced `<p>Alpha<p>COPY</p></p>`, invalid markup that Tiptap
          // restructures on the next save, moving every line number underneath
          // the agent. insert_content has always used this; so does this now.
          const anchored = insertAtAnchor({
            content: page.content,
            anchor: to.anchor as string,
            insertion: source.bytes,
            position: to.position ?? 'after',
            isRawText: destIsRawText,
          });
          if (!anchored.inserted) {
            // Mirrors insert_content: a missing anchor is a no-op the agent can
            // act on, not a failure — and nothing is written.
            return {
              success: true,
              inserted: false,
              pageId: page.id,
              title: page.title,
              message: `No line containing "${to.anchor}" was found in "${page.title}". Nothing was copied.`,
            };
          }
          edit = {
            oldContent: anchored.oldContent,
            newContent: anchored.newContent,
            newLineCount: anchored.newLineCount,
            previousLineCount: anchored.oldContent.split('\n').length,
            linesReplaced: 0,
            changeType: 'insertion',
          };
          anchorLine = anchored.anchorLine;
          break;
        }
        default:
          // Unreachable through the schema, which requires one of the four
          // modes for a page destination. Kept because `mode` is still
          // optional in the inferred type, so this is what keeps `edit`
          // definitely assigned — and it is the honest answer if a future
          // mode is added to the enum and not to this switch.
          return refuse('Unsupported mode', `Unknown destination mode "${String(to.mode)}".`);
      }
    } catch (error) {
      if (error instanceof LineRangeError) {
        return refuse(
          error.kind === 'stale' ? 'Page changed since it was read' : 'Line number out of range',
          error.message,
          {
            totalLines: lineCount,
            suggestion: 'Read the page again and re-address the copy against the line numbers it returns.',
            pageId: page.id,
          }
        );
      }
      throw error;
    }

    await deps.writePageContent({
      page,
      newContent: edit.newContent,
      context,
      metadata: {
        copiedFrom: source.label,
        changeType: edit.changeType,
        // An insertion replaces nothing, so its size is the lines it ADDED.
        linesChanged:
          edit.changeType === 'insertion'
            ? edit.newLineCount - edit.previousLineCount
            : edit.linesReplaced,
      },
    });

    // An insertion replaces nothing, so `linesReplaced` is 0 by construction —
    // reporting only that for a 400-line append reads as "nothing happened".
    // Insertion ONLY: on a replace this delta goes negative, and a field named
    // `linesAdded` reading -4 is a number an agent will misread. The replace
    // modes already describe themselves with linesReplaced + newLineCount.
    const isInsertion = edit.changeType === 'insertion';
    // Surfaced on SUCCESS, not only on the mismatch refusal: replace_lines and
    // insert_content both attach it to the result, and a page whose stored
    // content disagrees with its declared mode is exactly what an agent needs
    // told after a write, not just when one is refused.
    // From the content just STORED, not the pre-write row: a warning that
    // describes the document as it used to be is worse than none.
    const contentModeWarning = describeContentModeMismatch({ ...page, content: edit.newContent });

    return {
      success: true,
      pageId: page.id,
      title: page.title,
      type: page.type,
      contentMode: page.contentMode || 'html',
      mode: to.mode,
      ...(anchorLine !== null ? { anchorLine } : {}),
      sourceLabel: source.label,
      ...at(source),
      bytesCopied: Buffer.byteLength(source.bytes, 'utf8'),
      // From the edit result, never recomputed — five copies of this
      // arithmetic disagreeing is what #2463 was.
      linesReplaced: edit.linesReplaced,
      ...(isInsertion ? { linesAdded: edit.newLineCount - edit.previousLineCount } : {}),
      newLineCount: edit.newLineCount,
      previousLineCount: edit.previousLineCount,
      ...(contentModeWarning ? { contentModeWarning } : {}),
      // The chat card's diff: compact and capped, not the whole before/after
      // documents (CHAT-5) — this result is stored in the message row. Stripped
      // before the model sees it (copy-content-model-output.ts).
      diff: computeCompactLineDiff(edit.oldContent, edit.newContent),
      message: `Copied ${source.label} into "${page.title}" without re-transcribing it.`,
    };
  }

  async function writeToFile(
    to: CopyTo,
    source: ResolvedSource,
    context: ToolExecutionContext
  ): Promise<CopyResult> {
    if (!(await deps.isSandboxEnabledForContext(context))) return sandboxOff('write', 'copy into a page instead');
    const written = await deps.writeSandboxFile({
      path: to.path as string,
      content: source.bytes,
      environmentId: to.environmentId,
      context,
    });
    if (!written.success) return refuseSandbox('Could not write the destination file', written);
    return {
      success: true,
      path: to.path,
      sourceLabel: source.label,
      bytesCopied: written.bytesWritten,
      ...at(written),
      message: `Copied ${source.label} to ${to.path} without re-transcribing it.`,
    };
  }

  /**
   * A sandbox file to another sandbox file. On one machine that is one copy
   * inside it; between two, the bytes pass through the server, under the same
   * cap, budget and deadline as every other real file.
   */
  async function copyFileToFile(
    from: CopyFrom,
    to: CopyTo,
    deadlineAt: number,
    context: ToolExecutionContext
  ): Promise<CopyResult> {
    if (!(await deps.isSandboxEnabledForContext(context))) return sandboxOff('reach', 'copy between pages instead');
    const label = `file:${from.path}`;
    // The conversation's own id is the omitted default, spelled out.
    if ((from.environmentId ?? context.conversationId) !== (to.environmentId ?? context.conversationId)) {
      const read = await deps.readSandboxBinaryFile({ path: from.path as string, environmentId: from.environmentId, deadlineAt, context });
      if (!read.success) return refuseSandbox('Could not read the source file', read);
      const source: BinarySource = { binary: read.content, label, release: read.release, ...at(read) };
      return writeBinaryToFile(to, source, deadlineAt, context);
    }
    const copied = await deps.copySandboxFile({
      fromPath: from.path as string,
      toPath: to.path as string,
      environmentId: from.environmentId,
      deadlineAt,
      context,
    });
    if (!copied.success) {
      return copied.reason === 'empty_source' ? emptySource(label) : refuseSandbox('Could not copy the file', copied);
    }
    return {
      success: true,
      path: to.path,
      sourceLabel: label,
      bytesCopied: copied.bytesWritten,
      ...at(copied),
      message: `Copied ${label} to ${to.path} byte-for-byte inside the sandbox (${copied.bytesWritten} bytes).`,
    };
  }

  /** Writes the held bytes onward, and frees their budget either way. */
  async function writeBinaryToFile(
    to: CopyTo,
    source: BinarySource,
    deadlineAt: number,
    context: ToolExecutionContext
  ): Promise<CopyResult> {
    try {
      if (source.binary.byteLength === 0) return emptySource(source.label);
      if (now() >= deadlineAt) return timedOut();
      const written = await deps.writeSandboxBinaryFile({
        path: to.path as string,
        content: source.binary,
        environmentId: to.environmentId,
        deadlineAt,
        context,
      });
      if (!written.success) return refuseSandbox('Could not write the destination file', written);
      return {
        success: true,
        path: to.path,
        sourceLabel: source.label,
        bytesCopied: written.bytesWritten,
        ...(source.environment ? { sourceEnvironment: source.environment } : {}),
        ...at(written),
        message: `Copied ${source.label} to ${to.path} byte-for-byte (${written.bytesWritten} bytes). It is the real file: open it with the sandbox's tools.`,
      };
    } finally {
      source.release();
    }
  }

  /** A sandbox file filed into the drive as a new FILE page. */
  async function fileIntoDrive(
    from: CopyFrom,
    to: CopyTo,
    deadlineAt: number,
    context: ToolExecutionContext
  ): Promise<CopyResult> {
    if (!(await deps.isSandboxEnabledForContext(context))) return sandboxOff('reach', 'copy between pages instead');
    const parentId = to.parentId as string;
    const parent = await deps.findPage(parentId);
    if (!parent) return refuse('Parent page not found', `No page with ID "${parentId}".`);
    // Permission FIRST: nothing below may name the parent to a caller who
    // cannot edit it, and no sandbox time is spent on a filing that cannot land.
    if (!(await deps.canEditPage(context, parent.id))) {
      return refuse('Insufficient permissions', 'You do not have edit access to the parent page.');
    }

    const maxBytes = await deps.resolveMaxFileSize({ driveId: parent.driveId, context });
    if (maxBytes === null) {
      return refuse(
        'Could not resolve the storage plan',
        "This drive's storage plan could not be read, so its file-size limit is unknown and nothing was filed."
      );
    }

    const path = from.path as string;
    const read = await deps.readSandboxBinaryFile({
      path,
      maxBytes,
      environmentId: from.environmentId ?? to.environmentId,
      deadlineAt,
      context,
    });
    if (!read.success) {
      if (read.reason !== 'content_too_large') return refuseSandbox('Could not read the source file', read);
      return refuse(
        'Could not read the source file',
        `${read.error} A file in this drive can be at most ${maxBytes} bytes on its plan, and one copy moves at most the sandbox's binary copy limit. Nothing was filed.`,
        { limit: maxBytes, ...at(read) }
      );
    }
    // The bytes are held from here until they are stored: free their budget either way.
    try {
      if (read.content.byteLength === 0) return emptySource(`file:${path}`);
      if (now() >= deadlineAt) return timedOut();
      const filed = await fileReadBytes(parent, to.title as string, path, read.content, deadlineAt, context);
      return { ...filed, ...at(read) };
    } finally {
      read.release();
    }
  }

  async function fileReadBytes(
    parent: CopyPageRecord,
    title: string,
    path: string,
    content: Uint8Array,
    deadlineAt: number,
    context: ToolExecutionContext
  ): Promise<CopyResult> {
    const created = await deps.createFilePage({ parent, title, path, content, deadlineAt, context });
    if (!created.success) return refuse(created.error, created.message);
    return {
      success: true,
      // Says, in so many words, that this copy made a page (the renderer reads it).
      created: true,
      pageId: created.pageId,
      parentId: parent.id,
      driveId: created.driveId,
      title,
      mimeType: created.mimeType,
      sourceLabel: `file:${path}`,
      bytesCopied: content.byteLength,
      message:
        `Filed ${path} into the drive as the FILE page "${title}" (${content.byteLength} bytes, byte-for-byte). ` +
        'It is now being processed (verification, preview, text extraction); read_page shows it once that finishes.',
    };
  }

  return {
    copy_content: tool({
      description:
        'Copy content you already have from one place to another WITHOUT retyping it: page->page, page->file, file->page, file->file, file->new_file_page. ' +
        'The bytes move server-side, so this costs no output tokens and is byte-exact. ' +
        'Use it instead of pasting content into replace_lines, insert_content or writeFile. ' +
        'An uploaded FILE page (PDF, image, archive, …) copied to a sandbox file arrives as the REAL FILE — its original bytes, not its extracted text — so you can work on it with tools (pdfimages, tesseract, python). ' +
        "A file side is on this conversation's current machine unless it names another with environmentId, copied EXACTLY from list_environments; the result says which machine it used. " +
        'To put a sandbox file into the drive as a real file, use to.kind "new_file_page" with a parentId and a title (include the extension). ' +
        'It never converts between formats. To copy text into a new page, call create_page first (it takes no content), then copy into it.',
      inputSchema: copyContentInputSchema,
      toModelOutput: ({ output }) => toModelOutputForCopyContent(output),
      execute: async ({ from, to }, options) => {
        const context = readContext(options);
        if (!context?.userId) throw new Error('User authentication required');

        // Resolve BOTH page ids before doing any work. resolveOrThrowPageId
        // throws when neither an explicit id nor a page-in-view is available,
        // and resolving the destination lazily meant that throw landed AFTER
        // the source had been read — provisioning a sandbox, spending machine
        // time and writing an audit row for a copy that could never land.
        try {
          if (from.kind === 'page') resolveOrThrowPageId(from.pageId, context);
          if (to.kind === 'page') resolveOrThrowPageId(to.pageId, context);
        } catch (error) {
          return refuse(
            'No page specified',
            error instanceof Error ? error.message : String(error)
          );
        }

        // One deadline for the whole call, handed to every step.
        const deadlineAt = now() + COPY_CONTENT_DEADLINE_MS;

        // Real files: raw bytes, never decoded, never line-edited.
        if (to.kind === 'new_file_page') return fileIntoDrive(from, to, deadlineAt, context);
        if (from.kind === 'file' && to.kind === 'file') return copyFileToFile(from, to, deadlineAt, context);

        // Source first, destination second, write last. Nothing is written
        // until BOTH sides have been authorized.
        const source = await resolveSource(from, to, deadlineAt, context);
        if ('success' in source) return source;
        if ('binary' in source) return writeBinaryToFile(to, source, deadlineAt, context);

        // Named for the field it is reported as, and so it does not read as a
        // sibling of `source.bytes` — which is the copied TEXT, not a count.
        const sourceBytes = Buffer.byteLength(source.bytes, 'utf8');
        // A zero-byte source is the limit case of the truncation this tool
        // refuses to do: `replace` would empty the destination and report
        // success, with only `bytesCopied: 0` to say so. It nearly always means
        // the source is not what the agent thinks — an unextracted upload
        // (image, scanned PDF, extraction still pending) or an empty file — so
        // it is refused rather than executed.
        // Whitespace-only counts as empty: an unextracted upload commonly yields
        // a lone newline or a run of spaces rather than a truly empty string,
        // and copying that over a page is the same silent wipe.
        //
        // Unless the caller NARROWED the source explicitly — asking for lines
        // 2-2 of a document is a deliberate selection, and a blank separator
        // line is a legitimate thing to copy.
        const deliberatelyNarrowed =
          from.kind === 'page' && (from.lineStart !== undefined || from.lineEnd !== undefined);
        if (source.bytes.trim() === '' && !deliberatelyNarrowed) {
          return refuse(
            'Source is empty',
            `${source.label} has no content, so there is nothing to copy. Copying it would empty the destination rather than fill it. ` +
              `If the source is an uploaded file, its text may not have been extracted yet. ` +
              `To copy blank lines on purpose, name them with from.lineStart/from.lineEnd.`,
            { sourceBytes }
          );
        }
        if (sourceBytes > MAX_COPY_BYTES) {
          return refuse(
            'Source is too large to copy',
            `${source.label} is ${sourceBytes} bytes, over the ${MAX_COPY_BYTES}-byte limit. ` +
              `Narrow it with from.lineStart/from.lineEnd. It is NOT copied partially — a half-copied ` +
              `document looks complete, so this refuses instead.`,
            { sourceBytes, limit: MAX_COPY_BYTES }
          );
        }

        return to.kind === 'page'
          ? writeToPage(to, source, context)
          : writeToFile(to, source, context);
      },
    }),
  };
}
