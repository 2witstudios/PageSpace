import React from 'react';

import { TASK_TOOL_NAMES } from '@/components/ai/shared/chat/useAggregatedTasks';
import { REQUEST_ENV_APPROVAL_TOOL_NAME } from '@/imago/retained/lib/ai/tools/env-approval-tools';
import { ENVIRONMENT_CHANGE_TOOL_NAMES } from '@pagespace/lib/drive-envs/environment-change-wire';
import { ASK_USER_TOOL_NAME } from '@/lib/ai/tools/ask-user-tools';
import { RichContentRenderer } from './RichContentRenderer';
import { computeCompactLineDiff, computeFileDiff, countFileChanges, isLineChangeCounts, type CompactLineDiff } from '@pagespace/lib/utils/compact-line-diff';
import { holdsSecrets } from '@pagespace/lib/services/sandbox/secret-file';
import { RichDiffRenderer, isCompactLineDiff } from './RichDiffRenderer';
import { ToolDetails } from './ToolDetails';
import { sessionToolRenderers } from './session-tool-renderers';
import { browserToolRenderers } from './browser-tool-renderers';
import { CommandResultRenderer, isCommandResult } from './CommandResultRenderer';
import { maskSecrets, maskSecretsInText } from '@/lib/ai/tools/mask-secrets';
import { SandboxFileReadRenderer } from './SandboxFileReadRenderer';
import { SecretFileCard } from './SecretFileCard';
import { PageTreeRenderer, type TreeItem } from './PageTreeRenderer';
import { DriveListRenderer } from './DriveListRenderer';
import { ActionResultRenderer } from './ActionResultRenderer';
import { SearchResultsRenderer, type SearchResult } from './SearchResultsRenderer';
import { AgentListRenderer, type AgentInfo } from './AgentListRenderer';
import { ActivityRenderer, type ActivityItem } from './ActivityRenderer';
import { WebSearchRenderer, type WebSearchResult } from '@/components/ai/shared/chat/tool-calls/WebSearchRenderer';
import { MemberListRenderer, type MemberInfo } from '@/components/ai/shared/chat/tool-calls/MemberListRenderer';
import { SheetEditRenderer } from './SheetEditRenderer';
import { SheetFormatRenderer } from './SheetFormatRenderer';
import type { FormatOpInput, RegionInput, RuleInput } from '@/imago/retained-adapters/ui-contracts';
import { AgentConfigRenderer, type AgentConfigData } from './AgentConfigRenderer';
import { ModelListRenderer, type ModelListProvider } from '@/components/ai/shared/chat/tool-calls/ModelListRenderer';
import { WebFetchRenderer } from './WebFetchRenderer';
import { AccountApprovalCard, BrowserLoginRenderer, HttpRequestRenderer, SshCommandRenderer, type BrowserLoginToolOutput, type HttpRequestToolOutput, type SshCommandToolOutput } from '@/components/ai/shared/chat/tool-calls/HttpRequestRenderer';
import { TaskStatusRenderer } from '@/components/ai/shared/chat/tool-calls/TaskStatusRenderer';
import { CalendarEventRenderer, type CalendarEventData } from './calendar/CalendarEventRenderer';
import { CalendarEventListRenderer } from './calendar/CalendarEventListRenderer';
import { CalendarAvailabilityRenderer, type FreeSlot } from '@/components/ai/shared/chat/tool-calls/calendar/CalendarAvailabilityRenderer';
import { WorkflowListRenderer } from './workflow/WorkflowListRenderer';
import { WorkflowCard, type WorkflowData } from './workflow/WorkflowCard';
import { PlanBindingRenderer } from '@/components/ai/shared/chat/tool-calls/PlanBindingRenderer';
import { NotifyUserRenderer } from '@/components/ai/shared/chat/tool-calls/NotifyUserRenderer';

/**
 * Tool-call renderer registry.
 *
 * Single source of truth mapping an AI tool name to the rich card shown inside
 * the chat tool dropdown. `ToolCallRenderer` dispatches through this map; the
 * coverage test (`__tests__/registry-coverage.test.ts`) asserts every tool in
 * `pageSpaceTools` is either registered here or in {@link SPECIAL_HANDLED_TOOLS},
 * so a newly added tool can't ship without a renderer.
 *
 * A renderer returns `null` to fall through to the generic success/JSON
 * fallback (used when the expected payload shape is absent, e.g. an error
 * result).
 */

export interface ToolRenderContext {
  toolName: string;
  parsedInput: Record<string, unknown> | null;
  /** Parsed tool output; guaranteed non-null when a registry renderer runs. */
  parsedOutput: Record<string, unknown>;
  /** Raw, unparsed output (used by the generic JSON fallback). */
  output: unknown;
  error?: string;
}

export type ToolRenderer = (ctx: ToolRenderContext) => React.ReactNode;

// Several tool families return their payload nested under `data`; others return
// it flat. Prefer the nested object when present.
const pickData = (output: Record<string, unknown>): Record<string, unknown> => {
  const data = output.data;
  return data && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : output;
};

const buildChannelTranscript = (channelMessages: unknown): string | null => {
  if (!Array.isArray(channelMessages) || channelMessages.length === 0) {
    return null;
  }

  const lines = channelMessages.flatMap((entry, index) => {
    if (typeof entry !== 'object' || entry === null) {
      return [];
    }

    const message = entry as Record<string, unknown>;
    const lineNumber = typeof message.lineNumber === 'number' ? message.lineNumber : index + 1;
    const createdAt = typeof message.createdAt === 'string' ? message.createdAt : '';
    const senderName = typeof message.senderName === 'string' ? message.senderName : 'Unknown';
    const senderType = typeof message.senderType === 'string' ? message.senderType : 'user';
    const content = typeof message.content === 'string' ? message.content : '';

    const senderPrefix = senderType === 'agent'
      ? '[agent]'
      : senderType === 'global_assistant'
        ? '[assistant]'
        : '[user]';

    const timestamp = createdAt ? ` (${createdAt})` : '';
    return [`${lineNumber}→${senderPrefix} ${senderName}${timestamp}: ${content}`];
  });

  return lines.length > 0 ? lines.join('\n') : null;
};

const getSendChannelMessagePreview = (
  parsedInput: Record<string, unknown> | null,
  parsedOutput: Record<string, unknown>
): string | null => {
  const outputPreview = parsedOutput.messagePreview;
  if (typeof outputPreview === 'string' && outputPreview.trim().length > 0) {
    return outputPreview.trim();
  }

  const inputContent = parsedInput?.content;
  if (typeof inputContent === 'string' && inputContent.trim().length > 0) {
    return inputContent.trim();
  }

  return null;
};

// Convert the new list_pages structured pages array into a TreeItem tree.
const pagesArrayToTree = (pages: Array<{ id: string; title: string; type: string; path: string }>): TreeItem[] => {
  interface Entry { id: string; title: string; type: string; path: string; segments: string[] }
  const entries: Entry[] = pages.map(p => ({ ...p, segments: p.path.split('/').filter(Boolean) }));
  if (entries.length === 0) return [];

  // Start at the shallowest depth present so subfolder ls-results render flat,
  // not nested under a phantom parent node.
  const startDepth = Math.min(...entries.map(e => e.segments.length)) - 1;

  const build = (items: Entry[], depth: number): TreeItem[] => {
    const result: TreeItem[] = [];
    const seen = new Map<string, { entry?: Entry; children: Entry[] }>();
    for (const e of items) {
      if (e.segments.length <= depth) continue;
      const isDirect = e.segments.length === depth + 1;
      const key = isDirect ? e.id : e.segments[depth];
      if (!seen.has(key)) seen.set(key, { children: [] });
      const bucket = seen.get(key)!;
      if (isDirect) bucket.entry = e;
      else bucket.children.push(e);
    }
    for (const [, { entry, children }] of seen) {
      result.push({
        path: entry?.path ?? '',
        title: entry?.title ?? children[0]?.segments[depth] ?? 'Folder',
        type: entry?.type ?? 'FOLDER',
        pageId: entry?.id,
        children: build(children, depth + 1),
      });
    }
    return result;
  };

  return build(entries, startDepth);
};

// Parse the legacy list_pages "paths" string format into a tree structure.
// Path format: "📁 [FOLDER](Task) ID: xxx Path: /drive/folder"
const parsePathsToTree = (paths: string[]): TreeItem[] => {
  const pathRegex = /^\S+\s+\[([^\]]+)\](?:\s+\(Task\))?\s+ID:\s+(\S+)\s+Path:\s+(.+)$/;

  interface ParsedPage {
    type: string;
    pageId: string;
    fullPath: string;
    title: string;
    pathSegments: string[];
  }

  const parsedPages: ParsedPage[] = [];

  for (const path of paths) {
    const match = path.match(pathRegex);
    if (match) {
      const [, type, pageId, fullPath] = match;
      const segments = fullPath.split('/').filter(Boolean);
      const title = segments[segments.length - 1] || 'Untitled';
      parsedPages.push({ type, pageId, fullPath, title, pathSegments: segments });
    }
  }

  const buildTreeFromParsed = (pages: ParsedPage[], depth: number, parentPath: string[]): TreeItem[] => {
    const result: TreeItem[] = [];
    const seen = new Map<string, { page?: ParsedPage; children: ParsedPage[] }>();

    for (const page of pages) {
      if (page.pathSegments.length <= depth) continue;

      const currentSegment = page.pathSegments[depth];
      const isDirectChild = page.pathSegments.length === depth + 1;
      const mapKey = isDirectChild ? `${currentSegment}:${page.pageId}` : currentSegment;

      if (!seen.has(mapKey)) {
        seen.set(mapKey, { page: isDirectChild ? page : undefined, children: [] });
      }

      const entry = seen.get(mapKey)!;
      if (isDirectChild) {
        entry.page = page;
      } else {
        entry.children.push(page);
      }
    }

    for (const [, { page, children }] of seen) {
      const currentPath = [...parentPath, page?.title || children[0]?.pathSegments[depth] || 'unknown'];
      result.push({
        path: '/' + currentPath.join('/'),
        title: page?.title || children[0]?.pathSegments[depth] || 'Folder',
        type: page?.type ?? 'FOLDER',
        pageId: page?.pageId,
        children: buildTreeFromParsed(children, depth + 1, currentPath),
      });
    }

    return result;
  };

  return buildTreeFromParsed(parsedPages, 1, []);
};

/** The card chrome both sheet-formatting tools share. */
const sheetFormatCard = (output: Record<string, unknown>) => ({
  title: (output.title as string | undefined) || 'Sheet',
  pageId: output.pageId as string | undefined,
  message: output.message as string | undefined,
});

/**
 * Tools handled outside this registry as full-width cards in the wrapper
 * (they replace the collapsible shell rather than render inside it). Listed so
 * the coverage test recognises them as intentionally rendered.
 */
export const SPECIAL_HANDLED_TOOLS: Set<string> = new Set<string>([
  'show_page',
  'open_page_in_tab',
  ...TASK_TOOL_NAMES,
  'ask_agent',
  ASK_USER_TOOL_NAME,
  REQUEST_ENV_APPROVAL_TOOL_NAME,
  ...ENVIRONMENT_CHANGE_TOOL_NAMES,
  'generate_image',
]);

// pi uses lowercase tool names — these must match exactly what the pi coding agent sends.
export const CLI_TOOL_NAMES = ['read', 'write', 'edit', 'bash', 'find', 'grep', 'ls'] as const;
export const CLI_TOOL_SET = new Set<string>(CLI_TOOL_NAMES);

/**
 * read_page's numbered `content` without its `N→` prefixes: one per line,
 * stripped once. `[\s\S]`, so a CRLF line (trailing \r) or a line holding
 * U+2028 loses its number too.
 */
function stripReadPageLineNumbers(content: string): string {
  return content
    .split('\n')
    .map((line) => {
      const match = /^\d+→([\s\S]*)$/.exec(line);
      return match ? match[1] : line;
    })
    .join('\n');
}

/**
 * The diff card for a page edit (replace_lines, insert_content, copy_content),
 * or null when the result carries nothing to diff. New results carry a compact
 * capped `diff` computed when the tool ran (CHAT-5); rows stored before that
 * carry the full `oldContent`/`newContent`, and still render.
 */
function renderPageEditDiff(parsedOutput: Record<string, unknown>, changeSummary: unknown): React.ReactElement | null {
  const shared = {
    title: (parsedOutput.title as string | undefined) || 'Document',
    pageId: parsedOutput.pageId as string | undefined,
    changeSummary: typeof changeSummary === 'string' ? changeSummary : undefined,
  };
  if (isCompactLineDiff(parsedOutput.diff)) {
    return <RichDiffRenderer {...shared} diff={parsedOutput.diff} />;
  }
  if (typeof parsedOutput.oldContent === 'string' && typeof parsedOutput.newContent === 'string') {
    return <RichDiffRenderer {...shared} oldContent={parsedOutput.oldContent} newContent={parsedOutput.newContent} />;
  }
  return null;
}

/**
 * A script that used the agent's accounts (ADR 0012) — in a `bash` run or a saved
 * `tool__` — may have hit requests that wait for a person: the same card
 * http_request shows, one per distinct request, after the run's own content.
 */
function withAccountApprovals(content: React.ReactNode, parsedOutput: Record<string, unknown> | null | undefined): React.ReactNode {
  const accounts = parsedOutput?.accounts as { approvalsRequired?: NonNullable<HttpRequestToolOutput['approval']>[] } | undefined;
  const approvals = Array.isArray(accounts?.approvalsRequired) ? accounts.approvalsRequired : [];
  if (approvals.length === 0) return content;
  return (
    <>
      {content}
      {approvals.map((approval) => (
        <AccountApprovalCard key={`${approval.accountId}:${approval.requestDigest}`} approval={approval} />
      ))}
    </>
  );
}

/** What a saved tool printed, as text: its output on success, then its stderr, stdout and how to fix it. */
function savedToolContent(out: Record<string, unknown>): string {
  const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  const lines: string[] = [];
  if (typeof out.tool === 'string') lines.push(out.tool);
  if (out.success === true && out.output !== undefined && out.output !== '') lines.push(text(out.output));
  for (const key of ['stderr', 'stdout', 'fix'] as const) {
    if (typeof out[key] === 'string' && out[key] !== '') lines.push(`${key}:\n${out[key] as string}`);
  }
  return lines.join('\n\n');
}

/** What a `bash` run printed: its text as it came, or a run's stdout, stderr, a failing exit code and why it did not run. */
function bashOutput(output: unknown, run: Record<string, unknown> | null | undefined): string {
  if (typeof output === 'string') return output;
  if (!run) return '';
  return [run.stdout, run.stderr, typeof run.exitCode === 'number' && run.exitCode !== 0 ? `Exit code ${run.exitCode}` : null, run.error]
    .filter((text): text is string => typeof text === 'string' && text !== '')
    .map((text) => text.replace(/\n+$/, ''))
    .join('\n');
}

/** Where a sandbox tool ran, as the server named it. */
const environmentLabel = (parsedOutput: Record<string, unknown>): string | undefined => {
  const label = (parsedOutput.environment as { label?: unknown } | undefined)?.label;
  return typeof label === 'string' && label !== '' ? label : undefined;
};

const finalNewlineNote = ({ finalNewline }: CompactLineDiff): string | null =>
  finalNewline ? `The newline at the end of the file was ${finalNewline}.` : null;

/** The two texts an edit was given. They are pieces of a file, so a newline at the end of only one is a line break the edit made. */
const diffFragments = (before: string, after: string): CompactLineDiff => {
  const diff = computeFileDiff(before, after);
  return diff.finalNewline ? computeCompactLineDiff(before, after) : diff;
};

/**
 * The card for a file written or edited in an environment. The result carries
 * the whole file's `diff`. Without one, an edit is drawn from the call, a new
 * file as added lines, and any other write as the text it wrote: what was there
 * before is not known then, so none of it may read as added. A file that holds
 * secrets shows how much changed and nothing it says.
 */
function renderFileChange(parsedOutput: Record<string, unknown>, path: string, before: string | null, after: string): React.ReactElement {
  const where = environmentLabel(parsedOutput);
  const stored = isCompactLineDiff(parsedOutput.diff) ? parsedOutput.diff : null;
  if (isLineChangeCounts(parsedOutput.changes) || holdsSecrets(path, before ?? '', after)) {
    const counts = isLineChangeCounts(parsedOutput.changes) ? parsedOutput.changes : before === null ? null : countFileChanges(before, after);
    return <SecretFileCard path={path} counts={counts} environment={where} />;
  }
  if (!stored && before === null) {
    return (
      <>
        <RichContentRenderer title={path} content={after === '' ? 'The file is empty.' : after} plainText />
        <p className="px-1 text-xs text-muted-foreground">{['What was written. There is no comparison with the file before.', where].filter(Boolean).join(' · ')}</p>
      </>
    );
  }
  const isNew = parsedOutput.created === true;
  const diff = stored ?? (isNew ? computeFileDiff('', after) : diffFragments(before ?? '', after));
  const unchanged = diff.addedCount === 0 && diff.removedCount === 0;
  const note = finalNewlineNote(diff) ?? (unchanged ? (diff.newLineCount === 0 ? 'The file is empty.' : 'Nothing in the file changed.') : null);
  return (
    <RichDiffRenderer
      title={path}
      diff={diff}
      plainText
      showLineNumbers={stored !== null || isNew}
      badge={isNew ? 'created' : unchanged && !diff.finalNewline ? 'unchanged' : 'edited'}
      changeSummary={[note, where].filter(Boolean).join(' · ') || undefined}
    />
  );
}

/** The path a file tool was given, or the one it answered with. */
const filePath = (parsedInput: Record<string, unknown> | null, parsedOutput: Record<string, unknown>): string => {
  const path = parsedInput?.path ?? parsedOutput.path;
  return typeof path === 'string' && path !== '' ? path : 'File';
};

/**
 * What a call set, for tools whose result only confirms it: the field of the
 * input a person wants to read, and what to call it.
 */
const INPUT_TEXT: Record<string, { field: string; title: string }> = {
  create_drive: { field: 'context', title: 'Context' },
  update_drive_context: { field: 'context', title: 'New context' },
  create_command: { field: 'description', title: 'Description' },
  update_command: { field: 'description', title: 'New description' },
  create_tool: { field: 'description', title: 'Description' },
  update_tool: { field: 'description', title: 'New description' },
  schedule_wakeup: { field: 'prompt', title: 'What to do' },
  watch: { field: 'prompt', title: 'What to do' },
  set_calendar_trigger: { field: 'prompt', title: 'Instructions' },
  set_task_trigger: { field: 'prompt', title: 'Instructions' },
};

function withInputText(node: React.ReactNode, toolName: string, parsedInput: Record<string, unknown> | null, parsedOutput: Record<string, unknown> | null): React.ReactNode {
  const shown = Object.hasOwn(INPUT_TEXT, toolName) ? INPUT_TEXT[toolName] : undefined;
  const text = shown && parsedInput?.[shown.field];
  if (!shown || typeof text !== 'string' || text.trim() === '' || parsedOutput?.success === false || parsedOutput?.error) return node;
  return (
    <>
      {node}
      <RichContentRenderer title={shown.title} content={maskSecretsInText(text)} plainText />
    </>
  );
}

export const toolRenderers: Record<string, ToolRenderer> = {
  ...sessionToolRenderers,
  ...browserToolRenderers,

  // === SANDBOX FILES ===
  readFile: ({ parsedInput, parsedOutput }) => {
    if (parsedOutput.success !== true) return null;
    const path = filePath(parsedInput, parsedOutput);
    const environment = environmentLabel(parsedOutput);
    if (holdsSecrets(path, typeof parsedOutput.content === 'string' ? parsedOutput.content : '')) return <SecretFileCard path={path} environment={environment} />;
    return <SandboxFileReadRenderer path={path} output={parsedOutput} environment={environment} />;
  },

  writeFile: ({ parsedInput, parsedOutput }) => {
    if (parsedOutput.success !== true || typeof parsedInput?.content !== 'string') return null;
    return renderFileChange(parsedOutput, filePath(parsedInput, parsedOutput), parsedOutput.created === true ? '' : null, parsedInput.content);
  },

  editFile: ({ parsedInput, parsedOutput }) => {
    if (parsedOutput.success !== true || typeof parsedInput?.oldString !== 'string' || typeof parsedInput.newString !== 'string') return null;
    return renderFileChange(parsedOutput, filePath(parsedInput, parsedOutput), parsedInput.oldString, parsedInput.newString);
  },

  // === DRIVE TOOLS ===
  list_drives: ({ parsedOutput }) => {
    if (!parsedOutput.drives) return null;
    const drives = (parsedOutput.drives as Array<{ id: string; slug: string; title?: string; name?: string; description?: string; isPersonal?: boolean; memberCount?: number }>).map(d => ({
      id: d.id,
      name: d.name || d.title || 'Untitled',
      slug: d.slug,
      description: d.description,
      isPersonal: d.isPersonal,
      memberCount: d.memberCount,
    }));
    return <DriveListRenderer drives={drives} />;
  },

  create_drive: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="create"
      success={parsedOutput.success !== false}
      title={(parsedOutput.name || parsedOutput.title) as string | undefined}
      oldTitle={parsedOutput.oldName as string | undefined}
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  rename_drive: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="rename"
      success={parsedOutput.success !== false}
      title={(parsedOutput.name || parsedOutput.title) as string | undefined}
      oldTitle={parsedOutput.oldName as string | undefined}
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  // The agent SESSION's label (agent_workspaces), not a drive's — see
  // `tool-labels.ts` on why the two read differently in a transcript.
  rename_workspace: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="rename"
      success={parsedOutput.success !== false}
      title={parsedOutput.name as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  update_drive_context: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="update"
      success={parsedOutput.success !== false}
      title="Workspace Context"
      message={(parsedOutput.message as string | undefined) || 'Context updated successfully'}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  set_home_page: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="update"
      success={parsedOutput.success !== false}
      title="Home Page"
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  // === PAGE READ TOOLS ===
  list_pages: ({ parsedOutput }) => {
    const driveName = (parsedOutput.driveName ?? parsedOutput.driveSlug) as string | undefined;
    const driveId = parsedOutput.driveId as string | undefined;
    // New structured format
    if (parsedOutput.pages && Array.isArray(parsedOutput.pages)) {
      const tree = pagesArrayToTree(parsedOutput.pages as Array<{ id: string; title: string; type: string; path: string }>);
      return <PageTreeRenderer tree={tree} driveName={driveName} driveId={driveId} />;
    }
    // Legacy: pre-built tree
    if (parsedOutput.tree) {
      return <PageTreeRenderer tree={parsedOutput.tree as TreeItem[]} driveName={driveName} driveId={driveId} />;
    }
    // Legacy: raw path strings
    if (parsedOutput.paths && Array.isArray(parsedOutput.paths)) {
      const tree = parsePathsToTree(parsedOutput.paths as string[]);
      return <PageTreeRenderer tree={tree} driveName={driveName} driveId={driveId} />;
    }
    return null;
  },

  list_trash: ({ parsedOutput }) => {
    if (!parsedOutput.tree) return null;
    return (
      <PageTreeRenderer
        tree={parsedOutput.tree as TreeItem[]}
        driveName={parsedOutput.driveName as string | undefined}
        driveId={parsedOutput.driveId as string | undefined}
        title="Trash"
      />
    );
  },

  read_page: ({ parsedOutput }) => {
    const isSheet = parsedOutput.type === 'SHEET';
    // read_page returns its text once, as numbered `content` (CHAT-5); rows
    // stored before that also carry an un-numbered `rawContent`. The numbers
    // are stripped here, once and CRLF-safe, and the renderer is told not to
    // strip again. A SHEET keeps them: they are its A1 rows.
    const raw = typeof parsedOutput.rawContent === 'string' ? parsedOutput.rawContent : undefined;
    const numbered = typeof parsedOutput.content === 'string' ? parsedOutput.content : undefined;
    const directContentValue = raw ?? (numbered !== undefined && !isSheet ? stripReadPageLineNumbers(numbered) : numbered);
    const directContent = directContentValue !== undefined && directContentValue.length > 0
      ? directContentValue
      : undefined;
    const channelTranscript = buildChannelTranscript(parsedOutput.channelMessages);
    const hasChannelMessagesArray = Array.isArray(parsedOutput.channelMessages);
    const content = directContent ?? channelTranscript ?? (hasChannelMessagesArray ? 'Channel has no messages yet.' : undefined);

    if (content === undefined) return null;
    return (
      <RichContentRenderer
        title={(parsedOutput.title as string | undefined) || 'Document'}
        content={content}
        pageId={parsedOutput.pageId as string | undefined}
        pageType={parsedOutput.type as string | undefined}
        preserveLineNumbers={directContent !== undefined || isSheet}
      />
    );
  },

  // A sheet read renders as the table it already carries — the same
  // RichContentRenderer read_page uses, so a sheet looks the same whichever
  // tool fetched it.
  read_sheet: ({ parsedOutput }) => {
    const table = parsedOutput.table;
    // Returning null here for a failure envelope left an EMPTY card for
    // precisely the results the tool works hardest to explain — the
    // wrong-page-type, bad-tabIndex, mixed-paging and "do not overwrite it"
    // refusals all carry a message and no table. Fall through to the generic
    // success/failure renderer below, which shows them.
    if (parsedOutput.success === false) return null;
    if (typeof table !== 'string' || table.length === 0) return null;
    return (
      <RichContentRenderer
        title={(parsedOutput.title as string | undefined) || 'Sheet'}
        content={table}
        pageId={parsedOutput.pageId as string | undefined}
        pageType="SHEET"
        preserveLineNumbers
      />
    );
  },

  list_conversations: ({ parsedOutput }) => {
    if (!parsedOutput.conversations) return null;
    const conversations = parsedOutput.conversations as Array<{ conversationId: string; title?: string; firstMessagePreview?: string; messageCount?: number }>;
    return (
      <PageTreeRenderer
        tree={conversations.map(c => ({
          path: c.conversationId,
          title: c.title || c.firstMessagePreview?.slice(0, 40) || `Conversation ${c.conversationId?.slice(0, 8) ?? ''}`,
          type: 'AI_CHAT',
          pageId: c.conversationId,
          children: [],
        }))}
        title="Conversations"
      />
    );
  },

  read_conversation: ({ parsedOutput }) => {
    if (!parsedOutput.content) return null;
    return (
      <RichContentRenderer
        title={(parsedOutput.title as string | undefined) || 'Conversation'}
        content={parsedOutput.content as string}
        pageId={parsedOutput.pageId as string | undefined}
        pageType="AI_CHAT"
      />
    );
  },

  // === PAGE WRITE TOOLS ===
  // A copy into a page is exactly the "diff a human should review" case, so it
  // renders like the other line edits. A copy into a FILE has no prior content
  // to diff against, so it falls through to the action summary.
  copy_content: ({ parsedOutput }) => {
    // `inserted: false` rides on a success:true envelope (a missing insertAfter
    // anchor is a no-op the agent can act on, not a fault). Nothing was written
    // in that case, so it must not render as a completed update.
    const copied = parsedOutput.success !== false && parsedOutput.inserted !== false;
    const diffCard = copied ? renderPageEditDiff(parsedOutput, parsedOutput.message) : null;
    if (diffCard) return diffCard;
    // A sandbox file filed into the drive (to.kind "new_file_page") CREATED a page, and says so.
    return (
      <ActionResultRenderer
        actionType={parsedOutput.created === true ? 'create' : 'update'}
        success={copied}
        title={(parsedOutput.title as string | undefined) ?? (parsedOutput.path as string | undefined)}
        pageId={parsedOutput.pageId as string | undefined}
        message={parsedOutput.message as string | undefined}
        errorMessage={parsedOutput.error as string | undefined}
      />
    );
  },

  insert_content: ({ parsedOutput }) => {
    const diffCard = parsedOutput.success ? renderPageEditDiff(parsedOutput, parsedOutput.message) : null;
    if (diffCard) return diffCard;
    return (
      <ActionResultRenderer
        actionType="update"
        success={parsedOutput.success !== false}
        title={parsedOutput.title as string | undefined}
        pageId={parsedOutput.pageId as string | undefined}
        message={parsedOutput.message as string | undefined}
        errorMessage={parsedOutput.error as string | undefined}
      />
    );
  },

  replace_lines: ({ parsedOutput }) => {
    // A stored row with an empty oldContent or newContent never drew a diff
    // here; it falls through to the cards below, as it always did.
    const diffable = parsedOutput.diff || (parsedOutput.oldContent && parsedOutput.newContent);
    const diffCard = parsedOutput.success && diffable ? renderPageEditDiff(parsedOutput, parsedOutput.summary) : null;
    if (diffCard) return diffCard;
    if (parsedOutput.success && parsedOutput.newContent) {
      return (
        <RichContentRenderer
          title={(parsedOutput.title as string | undefined) || 'Document'}
          content={parsedOutput.newContent as string}
          pageId={parsedOutput.pageId as string | undefined}
        />
      );
    }
    return (
      <ActionResultRenderer
        actionType="update"
        success={parsedOutput.success !== false}
        title={parsedOutput.title as string | undefined}
        pageId={parsedOutput.pageId as string | undefined}
        pageType={parsedOutput.type as string | undefined}
        errorMessage={parsedOutput.error as string | undefined}
      />
    );
  },

  create_page: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="create"
      success={parsedOutput.success !== false}
      title={parsedOutput.title as string | undefined}
      pageId={parsedOutput.pageId as string | undefined}
      driveId={parsedOutput.driveId as string | undefined}
      pageType={parsedOutput.type as string | undefined}
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  open_page_pane: ({ parsedOutput }) => (
    <p className="px-3 py-2 text-sm text-muted-foreground">
      {typeof parsedOutput.error === 'string' ? parsedOutput.error
        : parsedOutput.presentation === 'pane' ? 'Page placed in the workspace grid.'
          : 'Page pane requested.'}
    </p>
  ),

  set_plan: ({ parsedOutput }) => (
    <PlanBindingRenderer
      bound
      success={parsedOutput.success !== false}
      title={parsedOutput.title as string | undefined}
      error={parsedOutput.error as string | undefined}
    />
  ),

  clear_plan: ({ parsedOutput }) => (
    <PlanBindingRenderer
      bound={false}
      success={parsedOutput.success !== false}
      error={parsedOutput.error as string | undefined}
    />
  ),

  rename_page: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="rename"
      success={parsedOutput.success !== false}
      title={(parsedOutput.newTitle || parsedOutput.title) as string | undefined}
      oldTitle={parsedOutput.oldTitle as string | undefined}
      pageId={parsedOutput.pageId as string | undefined}
      driveId={parsedOutput.driveId as string | undefined}
      pageType={parsedOutput.type as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  trash_page: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="trash"
      success={parsedOutput.success !== false}
      title={(parsedOutput.title || parsedOutput.name) as string | undefined}
      pageType={parsedOutput.pageType as string | undefined}
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  trash_drive: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="trash"
      success={parsedOutput.success !== false}
      title={(parsedOutput.title || parsedOutput.name) as string | undefined}
      pageType={parsedOutput.pageType as string | undefined}
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  restore_page: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="restore"
      success={parsedOutput.success !== false}
      title={(parsedOutput.title || parsedOutput.name) as string | undefined}
      pageId={parsedOutput.pageId as string | undefined}
      driveId={parsedOutput.driveId as string | undefined}
      pageType={parsedOutput.pageType as string | undefined}
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  restore_drive: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="restore"
      success={parsedOutput.success !== false}
      title={(parsedOutput.title || parsedOutput.name) as string | undefined}
      pageId={parsedOutput.pageId as string | undefined}
      driveId={parsedOutput.driveId as string | undefined}
      pageType={parsedOutput.pageType as string | undefined}
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  move_page: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="move"
      success={parsedOutput.success !== false}
      title={parsedOutput.title as string | undefined}
      pageId={parsedOutput.pageId as string | undefined}
      driveId={parsedOutput.driveId as string | undefined}
      pageType={parsedOutput.type as string | undefined}
      oldParent={parsedOutput.oldParentTitle as string | undefined}
      newParent={parsedOutput.newParentTitle as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  edit_sheet_cells: ({ parsedInput, parsedOutput }) => {
    if (parsedOutput.success === false) return null;
    return (
      <SheetEditRenderer
        inputCells={parsedInput?.cells as Array<{ address: string; value?: string }> | undefined}
        resultCells={parsedOutput.updatedCells as Array<{ address: string; type?: string }> | undefined}
        title={(parsedOutput.title as string | undefined) || 'Sheet'}
        pageId={parsedOutput.pageId as string | undefined}
        driveId={parsedOutput.driveId as string | undefined}
        cellsUpdated={parsedOutput.cellsUpdated as number | undefined}
      />
    );
  },
  // Formatting card, not the value table — see SheetFormatRenderer. Two shapes
  // mean "nothing landed": the tool's own refusal (`success: false`) and the
  // execute_tool wrapper's `{ error }` envelope, which carries no `success`
  // key and arrives with the model's UNVALIDATED parameters as the input.
  // Both fall through to the generic envelope, which prints the error.
  format_sheet: ({ parsedInput, parsedOutput }) => {
    if (parsedOutput.success === false || parsedOutput.error) return null;
    return (
      <SheetFormatRenderer
        {...sheetFormatCard(parsedOutput)}
        regions={parsedInput?.regions as RegionInput[] | undefined}
        removedRegionIds={parsedOutput.removedRegionIds as string[] | undefined}
        ops={parsedInput?.ops as FormatOpInput[] | undefined}
        regionsApplied={parsedOutput.regionsApplied as number | undefined}
        opsApplied={parsedOutput.opsApplied as number | undefined}
        cellsFormatted={parsedOutput.cellsFormatted as number | undefined}
        changed={parsedOutput.changed as boolean | undefined}
      />
    );
  },
  set_conditional_format: ({ parsedInput, parsedOutput }) => {
    if (parsedOutput.success === false || parsedOutput.error) return null;
    return (
      <SheetFormatRenderer
        {...sheetFormatCard(parsedOutput)}
        rules={parsedInput?.rules as RuleInput[] | undefined}
        // Removals as the store confirmed them under its lock — an id the
        // tab did not hold was never a removal and is not listed.
        removedRuleIds={parsedOutput.removedRuleIds as string[] | undefined}
        ruleIds={parsedOutput.ruleIds as string[] | undefined}
        ruleIdsAdded={parsedOutput.ruleIdsAdded as string[] | undefined}
        ruleMode={parsedOutput.mode as 'append' | 'replaceAll' | undefined}
        rulesAdded={parsedOutput.added as number | undefined}
        rulesRemoved={parsedOutput.removed as number | undefined}
        changed={parsedOutput.changed as boolean | undefined}
        skippedDuplicates={parsedOutput.skippedDuplicates as Array<{ index: number }> | undefined}
      />
    );
  },

  // === FORM TOOLS ===
  provision_form_target: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="create"
      success={parsedOutput.success !== false}
      title="Form target"
      pageId={parsedOutput.pageId as string | undefined}
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  update_form_target_status: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="update"
      success={parsedOutput.success !== false}
      title="Form target"
      pageId={parsedOutput.pageId as string | undefined}
      message={parsedOutput.status ? `Status: ${parsedOutput.status as string}` : undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  // === AGENT MESSAGES (SLP-2) ===
  notify_user: ({ parsedInput, parsedOutput }) => (
    <NotifyUserRenderer
      title={parsedInput?.title as string | undefined}
      message={parsedInput?.message as string | undefined}
      status={parsedOutput.status as string | undefined}
      reason={parsedOutput.reason as string | undefined}
      releaseAt={parsedOutput.releaseAt as string | undefined}
    />
  ),

  // === CHANNEL TOOLS ===
  send_channel_message: ({ parsedInput, parsedOutput }) => {
    const messagePreview = getSendChannelMessagePreview(parsedInput, parsedOutput);
    const channelTitle = parsedOutput.channelTitle;
    const previewTitle = typeof channelTitle === 'string' && channelTitle.length > 0
      ? `Message Preview · #${channelTitle}`
      : 'Message Preview';

    return (
      <div>
        <ActionResultRenderer
          actionType="update"
          success={parsedOutput.success !== false}
          title={channelTitle as string | undefined}
          pageId={parsedOutput.channelId as string | undefined}
          pageType="CHANNEL"
          message={(parsedOutput.summary || parsedOutput.message) as string | undefined}
          errorMessage={parsedOutput.error as string | undefined}
        />
        {messagePreview && (
          <RichContentRenderer
            title={previewTitle}
            content={messagePreview}
            pageId={parsedOutput.channelId as string | undefined}
            pageType="CHANNEL"
            maxHeight={220}
          />
        )}
      </div>
    );
  },

  delete_channel_message: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="delete"
      success={parsedOutput.success !== false}
      title={parsedOutput.channelTitle as string | undefined}
      pageType="CHANNEL"
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  // === SEARCH TOOLS ===
  regex_search: ({ parsedInput, parsedOutput }) => {
    if (!parsedOutput.results) return null;
    return (
      <SearchResultsRenderer
        results={parsedOutput.results as SearchResult[]}
        query={parsedInput?.pattern as string}
        searchType="regex"
        totalMatches={parsedOutput.totalMatches as number | undefined}
      />
    );
  },

  glob_search: ({ parsedInput, parsedOutput }) => {
    if (!parsedOutput.results) return null;
    return (
      <SearchResultsRenderer
        results={parsedOutput.results as SearchResult[]}
        query={parsedInput?.pattern as string}
        searchType="glob"
      />
    );
  },

  multi_drive_search: ({ parsedInput, parsedOutput }) => {
    if (!parsedOutput.results) return null;
    return (
      <SearchResultsRenderer
        results={parsedOutput.results as SearchResult[]}
        query={(parsedInput?.pattern || parsedInput?.query) as string}
        searchType="multi-drive"
        totalMatches={parsedOutput.totalMatches as number | undefined}
      />
    );
  },

  // === MEMBER TOOLS ===
  list_drive_members: ({ parsedOutput }) => {
    if (!Array.isArray(parsedOutput.members)) return null;
    const driveName = (parsedOutput.stats as { driveName?: string } | undefined)?.driveName;
    return (
      <MemberListRenderer
        members={parsedOutput.members as MemberInfo[]}
        title={driveName ? `Members · ${driveName}` : 'Members'}
      />
    );
  },

  list_collaborators: ({ parsedOutput }) => {
    if (!Array.isArray(parsedOutput.collaborators)) return null;
    return <MemberListRenderer members={parsedOutput.collaborators as MemberInfo[]} title="Collaborators" />;
  },

  // === ROLE MANAGEMENT TOOLS ===
  list_drive_roles: ({ parsedOutput }) => {
    if (!Array.isArray(parsedOutput.roles)) return null;
    const roles = parsedOutput.roles as Array<{ name: string; description?: string | null; driveWidePermissions?: { canView: boolean; canEdit: boolean; canShare: boolean } | null }>;
    const driveName = (parsedOutput.stats as { driveName?: string } | undefined)?.driveName;
    const content = roles.length
      ? roles.map((r) => {
          const dwp = r.driveWidePermissions;
          const scope = dwp ? ` (drive-wide: ${[dwp.canView && 'view', dwp.canEdit && 'edit', dwp.canShare && 'share'].filter(Boolean).join('/') || 'none'})` : '';
          return `• ${r.name}${scope}${r.description ? ` — ${r.description}` : ''}`;
        }).join('\n')
      : 'No custom roles yet';
    return <RichContentRenderer title={driveName ? `Roles · ${driveName}` : 'Roles'} content={content} />;
  },

  get_drive_role: ({ parsedOutput }) => {
    const role = parsedOutput.role as { name: string; description?: string | null; driveWidePermissions?: { canView: boolean; canEdit: boolean; canShare: boolean } | null; permissions?: Record<string, unknown> } | undefined;
    if (!role) return null;
    const dwp = role.driveWidePermissions;
    const lines = [
      role.description ? `${role.description}` : null,
      dwp ? `Drive-wide: ${[dwp.canView && 'view', dwp.canEdit && 'edit', dwp.canShare && 'share'].filter(Boolean).join('/') || 'none'}` : 'Drive-wide: not set',
      `Per-page grants: ${Object.keys(role.permissions ?? {}).length}`,
    ].filter(Boolean).join('\n');
    return <RichContentRenderer title={`Role · ${role.name}`} content={lines} />;
  },

  create_drive_role: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="create"
      success={parsedOutput.success !== false}
      title={(parsedOutput.role as { name?: string } | undefined)?.name ?? 'Role'}
      message={parsedOutput.summary as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  update_drive_role: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="update"
      success={parsedOutput.success !== false}
      title={(parsedOutput.role as { name?: string } | undefined)?.name ?? 'Role'}
      message={parsedOutput.summary as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  delete_drive_role: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="delete"
      success={parsedOutput.success !== false}
      title="Role"
      message={parsedOutput.summary as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  set_role_page_permissions: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="update"
      success={parsedOutput.success !== false}
      title="Role Page Permissions"
      message={parsedOutput.summary as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  set_role_drive_wide_permissions: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="update"
      success={parsedOutput.success !== false}
      title="Role Drive-Wide Permissions"
      message={parsedOutput.summary as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  remove_role_page_permissions: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="remove"
      success={parsedOutput.success !== false}
      title="Role Page Permissions"
      message={parsedOutput.summary as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  // === AGENT TOOLS ===
  list_agents: ({ parsedOutput }) => {
    if (!parsedOutput.agents) return null;
    return <AgentListRenderer agents={parsedOutput.agents as AgentInfo[]} />;
  },

  multi_drive_list_agents: ({ parsedOutput }) => {
    if (!parsedOutput.agents) return null;
    return <AgentListRenderer agents={parsedOutput.agents as AgentInfo[]} isMultiDrive />;
  },

  list_models: ({ parsedOutput }) => {
    if (!Array.isArray(parsedOutput.providers)) return null;
    return <ModelListRenderer providers={parsedOutput.providers as ModelListProvider[]} />;
  },

  update_agent_config: ({ parsedOutput }) => {
    if (parsedOutput.success === false) return null;
    return (
      <AgentConfigRenderer
        title={(parsedOutput.title as string | undefined) || 'Agent'}
        updatedFields={parsedOutput.updatedFields as string[] | undefined}
        config={parsedOutput.agentConfig as AgentConfigData | undefined}
        message={parsedOutput.message as string | undefined}
        pageId={parsedOutput.id as string | undefined}
      />
    );
  },

  // === WEB ===
  web_search: ({ parsedInput, parsedOutput }) => {
    if (!parsedOutput.results) return null;
    return (
      <WebSearchRenderer
        results={parsedOutput.results as WebSearchResult[]}
        query={parsedInput?.query as string}
      />
    );
  },

  // Plain list of ids, names and sites: the generic view shows it well.
  list_accounts: () => null,
  http_request: ({ parsedInput, parsedOutput }) => (
    <HttpRequestRenderer method={parsedInput?.method as string | undefined} url={parsedInput?.url as string | undefined} output={parsedOutput as HttpRequestToolOutput} />
  ),
  ssh_exec: ({ parsedInput, parsedOutput }) => <SshCommandRenderer command={parsedInput?.command as string | undefined} output={parsedOutput as SshCommandToolOutput} />,
  browser_login: ({ parsedInput, parsedOutput }) => <BrowserLoginRenderer origin={parsedInput?.origin as string | undefined} output={parsedOutput as BrowserLoginToolOutput} />,
  web_fetch: ({ parsedInput, parsedOutput }) => {
    if (parsedOutput.success === false) return null;
    const url = (parsedOutput.url as string | undefined) ?? (parsedInput?.url as string | undefined);
    if (!url) return null;
    return (
      <WebFetchRenderer
        url={url}
        content={parsedOutput.content as string | undefined}
        contentLength={parsedOutput.contentLength as number | undefined}
        truncated={Boolean(parsedOutput.truncated)}
      />
    );
  },

  // === ACTIVITY ===
  get_activity: ({ parsedOutput }) => {
    if (parsedOutput.activities) {
      return (
        <ActivityRenderer
          activities={parsedOutput.activities as ActivityItem[]}
          period={parsedOutput.period as string | undefined}
        />
      );
    }
    if (parsedOutput.drives && Array.isArray(parsedOutput.drives)) {
      const actors = (parsedOutput.actors || []) as Array<{ email: string; name: string | null; isYou: boolean; count: number }>;
      const driveGroups = parsedOutput.drives as Array<{
        drive: { id: string; name: string; slug: string; context: string | null };
        activities: Array<{
          id: string;
          ts: string;
          op: string;
          res: string;
          title: string | null;
          pageId: string | null;
          actor: number;
          ai?: string;
          fields?: string[];
          delta?: Record<string, unknown>;
        }>;
        stats: { total: number; byOp: Record<string, number>; aiCount: number };
      }>;

      const opToAction = (op: string): 'created' | 'updated' | 'deleted' | 'restored' | 'moved' | 'commented' | 'renamed' => {
        switch (op) {
          case 'create': return 'created';
          case 'update': return 'updated';
          case 'delete':
          case 'trash': return 'deleted';
          case 'restore': return 'restored';
          case 'move':
          case 'reorder': return 'moved';
          case 'rename': return 'renamed';
          default: return 'updated';
        }
      };

      const flatActivities: ActivityItem[] = [];
      for (const group of driveGroups) {
        for (const activity of group.activities) {
          const actor = actors[activity.actor];
          flatActivities.push({
            id: activity.id,
            action: opToAction(activity.op),
            pageId: activity.pageId || undefined,
            pageTitle: activity.title || undefined,
            pageType: activity.res === 'page' ? undefined : activity.res,
            driveId: group.drive.id,
            driveName: group.drive.name,
            actorName: actor?.name || actor?.email || undefined,
            timestamp: activity.ts,
            summary: activity.ai ? `AI-generated (${activity.ai})` : undefined,
          });
        }
      }

      flatActivities.sort((a, b) => {
        const timeA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
        const timeB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
        return timeB - timeA;
      });

      const meta = parsedOutput.meta as { window?: string } | undefined;
      const period = meta?.window ? `Last ${meta.window}` : undefined;

      return <ActivityRenderer activities={flatActivities} period={period} />;
    }
    return null;
  },

  // === TASK TOOLS ===
  get_assigned_tasks: ({ parsedOutput }) => {
    if (!parsedOutput.tasks) return null;
    const tasks = parsedOutput.tasks as Array<{ id: string; title: string; status?: string; pageId?: string }>;
    return (
      <PageTreeRenderer
        tree={tasks.map(t => ({
          path: t.id,
          title: `${t.status === 'completed' ? '[Done] ' : ''}${t.title}`,
          type: 'TASK_LIST',
          pageId: t.pageId,
          children: [],
        }))}
        title="Assigned Tasks"
      />
    );
  },

  create_task_status: ({ parsedOutput }) => {
    if (parsedOutput.error && !parsedOutput.slug) {
      return (
        <ActionResultRenderer
          actionType="create"
          success={false}
          title="Status"
          errorMessage={parsedOutput.error as string}
        />
      );
    }
    if (!parsedOutput.name) return null;
    return (
      <TaskStatusRenderer
        name={parsedOutput.name as string}
        slug={parsedOutput.slug as string | undefined}
        group={parsedOutput.group as string | undefined}
        color={parsedOutput.color as string | undefined}
        message={parsedOutput.message as string | undefined}
      />
    );
  },

  // === CALENDAR (READ) ===
  list_calendar_events: ({ parsedOutput }) => {
    const events = pickData(parsedOutput).events;
    if (!Array.isArray(events)) return null;
    return <CalendarEventListRenderer events={events as CalendarEventData[]} />;
  },

  get_calendar_event: ({ parsedOutput }) => {
    const event = pickData(parsedOutput).event;
    if (!event || typeof event !== 'object') return null;
    return <CalendarEventRenderer event={event as unknown as CalendarEventData} />;
  },

  check_calendar_availability: ({ parsedOutput }) => {
    const data = pickData(parsedOutput);
    const freeSlots = data.freeSlots;
    if (!Array.isArray(freeSlots)) return null;
    return <CalendarAvailabilityRenderer freeSlots={freeSlots as FreeSlot[]} hasMore={Boolean(data.hasMore)} />;
  },

  // === CALENDAR (WRITE) ===
  create_calendar_event: ({ parsedOutput }) => {
    if (parsedOutput.success === false) return null;
    const data = pickData(parsedOutput);
    if (!data.title) return null;
    return <CalendarEventRenderer event={data as unknown as CalendarEventData} actionLabel="Created" />;
  },

  update_calendar_event: ({ parsedOutput }) => {
    if (parsedOutput.success === false) return null;
    const data = pickData(parsedOutput);
    if (!data.title) return null;
    return <CalendarEventRenderer event={data as unknown as CalendarEventData} actionLabel="Updated" />;
  },

  delete_calendar_event: ({ parsedOutput }) => {
    const data = pickData(parsedOutput);
    return (
      <ActionResultRenderer
        actionType="delete"
        success={parsedOutput.success !== false}
        title={data.title as string | undefined}
        message={parsedOutput.summary as string | undefined}
        errorMessage={parsedOutput.error as string | undefined}
      />
    );
  },

  rsvp_calendar_event: ({ parsedOutput }) => {
    const data = pickData(parsedOutput);
    const status = data.status as string | undefined;
    return (
      <ActionResultRenderer
        actionType="rsvp"
        success={parsedOutput.success !== false}
        title={data.eventTitle as string | undefined}
        message={status ? `Responded ${status}` : (parsedOutput.summary as string | undefined)}
        errorMessage={parsedOutput.error as string | undefined}
      />
    );
  },

  invite_calendar_attendees: ({ parsedOutput }) => {
    const data = pickData(parsedOutput);
    return (
      <ActionResultRenderer
        actionType="invite"
        success={parsedOutput.success !== false}
        title={data.eventTitle as string | undefined}
        message={parsedOutput.summary as string | undefined}
        errorMessage={parsedOutput.error as string | undefined}
      />
    );
  },

  remove_calendar_attendee: ({ parsedOutput }) => {
    const data = pickData(parsedOutput);
    return (
      <ActionResultRenderer
        actionType="remove"
        success={parsedOutput.success !== false}
        title={data.eventTitle as string | undefined}
        message={parsedOutput.summary as string | undefined}
        errorMessage={parsedOutput.error as string | undefined}
      />
    );
  },

  list_event_drives: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="update"
      success={parsedOutput.success !== false}
      message={parsedOutput.summary as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  share_event_with_drive: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="create"
      success={parsedOutput.success !== false}
      message={parsedOutput.summary as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  unshare_event_from_drive: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="delete"
      success={parsedOutput.success !== false}
      message={parsedOutput.summary as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  // === COMMAND TOOLS ===
  create_command: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="create"
      success={parsedOutput.success !== false}
      title={typeof parsedOutput.trigger === 'string' ? `/${parsedOutput.trigger}` : undefined}
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  update_command: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="update"
      success={parsedOutput.success !== false}
      title={typeof parsedOutput.trigger === 'string' ? `/${parsedOutput.trigger}` : undefined}
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  delete_command: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="delete"
      success={parsedOutput.success !== false}
      title={typeof parsedOutput.trigger === 'string' ? `/${parsedOutput.trigger}` : undefined}
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  list_commands: ({ parsedOutput }) => {
    const cmds = parsedOutput.commands;
    if (!Array.isArray(cmds) || cmds.length === 0) return null;
    return (
      <PageTreeRenderer
        tree={(cmds as Array<{ id: string; trigger: string; description: string; scope: string; enabled?: boolean }>).map((c) => ({
          path: `/${c.trigger}`,
          title: `/${c.trigger}`,
          type: 'DOCUMENT',
          pageId: c.id,
          children: [],
        }))}
        title="Commands"
      />
    );
  },

  // === SAVED (CALLABLE) TOOLS ===
  // Success only when the result says so: a rejected call is an `{ error }` envelope with no `success`.
  create_tool: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="create"
      success={parsedOutput.success === true}
      title={typeof parsedOutput.callAs === 'string' ? parsedOutput.callAs : undefined}
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  update_tool: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="update"
      success={parsedOutput.success === true}
      title={typeof parsedOutput.callAs === 'string' ? parsedOutput.callAs : undefined}
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  delete_tool: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="delete"
      success={parsedOutput.success === true}
      title={typeof parsedOutput.name === 'string' ? `tool__${parsedOutput.name}` : undefined}
      message={parsedOutput.message as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  list_tools: ({ parsedOutput }) => {
    const tools = parsedOutput.tools;
    if (!Array.isArray(tools) || tools.length === 0) return null;
    return (
      <PageTreeRenderer
        tree={(tools as Array<{ toolId: string; callAs: string; version: number }>).map((t) => ({
          path: t.callAs,
          title: `${t.callAs} v${t.version}`,
          type: 'CODE',
          pageId: t.toolId,
          children: [],
        }))}
        title="Saved tools"
      />
    );
  },

  // load_skill returns the instruction body as a plain string (`output`;
  // `parsedOutput` is {}). Render a collapsed "Loaded skill" acknowledgement
  // like pi's [skill] row rather than dumping the full instruction pack —
  // soft errors (which don't carry <skill_instructions>) fall through to the
  // generic renderer so the failure text stays visible.
  load_skill: ({ parsedInput, output }) => {
    const name = typeof parsedInput?.name === 'string' ? parsedInput.name : undefined;
    const content = typeof output === 'string' ? output : null;
    if (!name || !content || !content.includes('<skill_instructions')) return null;
    const lines = content.split('\n');
    const preview = lines.slice(0, 12).join('\n') + (lines.length > 12 ? '\n…' : '');
    return <RichContentRenderer title={`Skill: ${name}`} content={preview} />;
  },


  // === WORKFLOWS ===
  list_workflows: ({ parsedOutput }) => {
    if (!Array.isArray(parsedOutput.workflows)) return null;
    return <WorkflowListRenderer workflows={parsedOutput.workflows as WorkflowData[]} />;
  },

  create_workflow: ({ parsedInput, parsedOutput }) => {
    if (parsedOutput.success === false || !parsedOutput.workflowId) return null;
    const trigger = parsedInput?.agentTrigger as { agentPageId?: string } | undefined;
    const workflow: WorkflowData = {
      ...(parsedOutput as unknown as WorkflowData),
      agentPageId: trigger?.agentPageId,
      driveId: parsedInput?.driveId as string | undefined,
    };
    return <WorkflowCard workflow={workflow} />;
  },

  update_workflow: ({ parsedInput, parsedOutput }) => {
    if (parsedOutput.success === false || !parsedOutput.workflowId) return null;
    const trigger = parsedInput?.agentTrigger as { agentPageId?: string } | undefined;
    const workflow: WorkflowData = {
      ...(parsedOutput as unknown as WorkflowData),
      agentPageId: trigger?.agentPageId,
    };
    return <WorkflowCard workflow={workflow} />;
  },

  delete_workflow: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="delete"
      success={parsedOutput.success !== false}
      title="Workflow"
      message={parsedOutput.summary as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  // === WAKEUPS AND WATCHES (SLP-1) ===
  schedule_wakeup: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="create"
      success={parsedOutput.success !== false}
      title="Scheduled wakeup"
      message={parsedOutput.summary as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  watch: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="create"
      success={parsedOutput.success !== false}
      title="Watch"
      message={parsedOutput.summary as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  list_wakeups: ({ parsedOutput }) => {
    if (!Array.isArray(parsedOutput.wakeups)) return null;
    const items = parsedOutput.wakeups as Array<{ kind?: string; prompt?: string; nextFire?: string | null; watching?: string | null }>;
    if (items.length === 0) return <RichContentRenderer title="Scheduled" content="Nothing scheduled." />;
    const lines = items.map((item) =>
      item.kind === 'watch'
        ? `- Watch: ${item.watching ?? 'pages'} — ${item.prompt ?? ''}`
        : `- Wakeup${item.nextFire ? ` at ${item.nextFire}` : ''} — ${item.prompt ?? ''}`,
    );
    return <RichContentRenderer title={`Scheduled (${items.length})`} content={lines.join('\n')} />;
  },

  cancel_wakeup: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="delete"
      success={parsedOutput.success !== false}
      title="Wakeup"
      message={parsedOutput.summary as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  // === TRIGGER TOOLS ===
  set_calendar_trigger: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="update"
      success={parsedOutput.success !== false}
      title="Calendar Trigger"
      message={(parsedOutput.summary || parsedOutput.message) as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  delete_calendar_trigger: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="delete"
      success={parsedOutput.success !== false}
      title="Calendar Trigger"
      message={(parsedOutput.summary || parsedOutput.message) as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  set_task_trigger: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="update"
      success={parsedOutput.success !== false}
      title="Task Trigger"
      message={(parsedOutput.summary || parsedOutput.message) as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  delete_task_trigger: ({ parsedOutput }) => (
    <ActionResultRenderer
      actionType="delete"
      success={parsedOutput.success !== false}
      title="Task Trigger"
      message={(parsedOutput.summary || parsedOutput.message) as string | undefined}
      errorMessage={parsedOutput.error as string | undefined}
    />
  ),

  // === CLI TOOLS (pi / pagespace-cli) ===
  // pi tool names are lowercase (read, write, edit, bash, find, grep, ls).
  // These tools return plain strings so `output` carries the content and `parsedOutput` is {}.
  // Renderers must read from `output` directly.

  read: ({ parsedInput, output }) => {
    const path = (parsedInput?.path ?? parsedInput?.file_path) as string | undefined;
    const content = typeof output === 'string' ? output : null;
    if (!content) return null;
    const lines = content.split('\n');
    const preview = lines.slice(0, 20).join('\n') + (lines.length > 20 ? '\n…' : '');
    return <RichContentRenderer title={path ?? 'File'} content={preview} />;
  },

  write: ({ parsedInput, parsedOutput, output }) => {
    if (output == null) return null;
    // pagespace-cli returns a bare "ok" string today, so parsedOutput won't
    // carry oldContent/newContent yet — this upgrades automatically once the
    // CLI reports before/after content instead of just success. Gated on
    // `success` (mirroring insert_content) so a future failed write carrying
    // stale content fields doesn't render as if it succeeded.
    if (parsedOutput.success !== false && typeof parsedOutput.oldContent === 'string' && typeof parsedOutput.newContent === 'string') {
      return (
        <RichDiffRenderer
          title={(parsedInput?.file_path as string | undefined) ?? 'File'}
          oldContent={parsedOutput.oldContent}
          newContent={parsedOutput.newContent}
        />
      );
    }
    return (
      <ActionResultRenderer
        actionType="create"
        success={true}
        title={parsedInput?.file_path as string | undefined}
      />
    );
  },

  edit: ({ parsedInput, parsedOutput, output }) => {
    if (output == null) return null;
    // Same opportunistic upgrade as `write` above, same success gating.
    if (parsedOutput.success !== false && typeof parsedOutput.oldContent === 'string' && typeof parsedOutput.newContent === 'string') {
      return (
        <RichDiffRenderer
          title={(parsedInput?.file_path as string | undefined) ?? 'File'}
          oldContent={parsedOutput.oldContent}
          newContent={parsedOutput.newContent}
        />
      );
    }
    return (
      <ActionResultRenderer
        actionType="update"
        success={true}
        title={parsedInput?.file_path as string | undefined}
      />
    );
  },

  bash: ({ parsedInput, parsedOutput, output }) => {
    const command = parsedInput?.command as string | undefined;
    const printed = bashOutput(output, parsedOutput);
    if (!command && !printed) return null;
    const lines = printed.split('\n');
    // An error comes last, so a long run keeps its end as well as its start.
    const preview = lines.length > 20 ? [...lines.slice(0, 10), '…', ...lines.slice(-10)].join('\n') : printed;
    const content = [command ? `$ ${command}` : null, printed ? preview : null]
      .filter(Boolean)
      .join('\n');
    return withAccountApprovals(<RichContentRenderer title="Bash" content={content} plainText />, parsedOutput);
  },

  /**
   * The environment DIRECTORY. Worth a rich renderer rather than raw JSON
   * because this is the one place a person can see WHICH of their machines the
   * assistant can currently reach — and, by its absence, which they have not
   * switched on. The label is what a person recognises; the id is shown because
   * it is what the next call will name, so a wrong one is legible here too.
   */
  list_environments: ({ parsedOutput }) => {
    const environments = parsedOutput?.environments;
    if (!Array.isArray(environments)) return null;
    const rows = environments
      .map((entry) => {
        const row = entry as { id?: unknown; label?: unknown; substrate?: unknown; kind?: unknown };
        if (typeof row.label !== 'string' || typeof row.id !== 'string') return null;
        // User language, never the code token. The epic's naming rule is
        // explicit: the user noun is "environment", `sprite` is an internal
        // substrate value, and "machine" is reserved for Fly Machines — so a
        // cloud env must never render as "staging (sprite)".
        const where =
          row.kind === 'conversation'
            ? 'this conversation'
            : row.substrate === 'local'
              ? 'your computer'
              : row.substrate === 'sprite'
                ? 'cloud'
                : '';
        return `${row.label}${where ? ` (${where})` : ''}\n  ${row.id}`;
      })
      .filter((row): row is string => row !== null);
    if (rows.length === 0) return null;
    const notice = typeof parsedOutput?.notice === 'string' ? parsedOutput.notice : null;
    return (
      <RichContentRenderer
        title={`Environments (${rows.length})`}
        content={[rows.join('\n'), notice].filter(Boolean).join('\n\n')}
      />
    );
  },

  find: ({ parsedInput, output }) => {
    const pattern = parsedInput?.pattern as string | undefined;
    const content = typeof output === 'string' ? output : null;
    if (!content) return null;
    return <RichContentRenderer title={pattern ? `Find: ${pattern}` : 'Find'} content={content} />;
  },

  grep: ({ parsedInput, output }) => {
    const pattern = parsedInput?.pattern as string | undefined;
    const content = typeof output === 'string' ? output : null;
    if (!content) return null;
    return <RichContentRenderer title={pattern ? `Grep: ${pattern}` : 'Grep'} content={content} />;
  },

  ls: ({ parsedInput, output }) => {
    const path = parsedInput?.path as string | undefined;
    const content = typeof output === 'string' ? output : null;
    if (!content) return null;
    return <RichContentRenderer title={path ?? 'Directory'} content={content} />;
  },
};

/** Fields the action card already shows, so the details under it do not repeat them. */
const SHOWN_ON_ACTION_CARD = ['success', 'title', 'name', 'message', 'error'];

/**
 * What these typed can be a password with nothing to say so, and what they
 * answer can repeat it. Their cards say that text was typed; when one fails, the
 * generic card shows only the error. A browser or shell tool from elsewhere, such
 * as an integration's `browser_fill_form`, is treated the same way.
 */
const hidesTypedText = (toolName: string): boolean =>
  /(^|_)(browser_type|send_shell)$/.test(toolName) || (toolRenderers[toolName] === undefined && (/(^|_)browser_/.test(toolName) || /_shell$/.test(toolName)));

/**
 * Resolve the rich content for a tool call. Applies the error short-circuit and
 * the generic success / raw-JSON fallbacks around the registry lookup, matching
 * the prior inline behaviour of ToolCallRenderer.
 */
export function renderToolContent(ctx: {
  toolName: string;
  parsedInput: Record<string, unknown> | null;
  parsedOutput: Record<string, unknown> | null;
  output: unknown;
  error?: string;
}): React.ReactNode {
  const { toolName, parsedInput, output, error } = ctx;
  // A plain-text result is a result: without this the sidebar's parser, which
  // answers null for text that is not JSON, left such a call saying only "Completed".
  const parsedOutput = ctx.parsedOutput ?? (typeof output === 'string' && output !== '' ? {} : null);

  if (error) {
    return (
      <ActionResultRenderer
        actionType="update"
        success={false}
        errorMessage={maskSecretsInText(error)}
        title={typeof parsedInput?.title === 'string' ? maskSecretsInText(parsedInput.title) : undefined}
      />
    );
  }

  // CLI tool renderers receive plain-string output so parsedOutput is always {}.
  // Only bypass the parsedOutput null-guard when a result is actually available
  // (output != null) — otherwise a pending write/edit would show a premature
  // success card before the client has executed the tool. Server tool renderers
  // only run when parsedOutput is present for the same reason.
  const renderer = toolRenderers[toolName];
  if (renderer) {
    const isCliTool = CLI_TOOL_SET.has(toolName);
    if ((isCliTool && output != null) || parsedOutput) {
      const node = renderer({ toolName, parsedInput, parsedOutput: parsedOutput ?? {}, output, error });
      if (node != null) return withInputText(node, toolName, parsedInput, parsedOutput);
    }
  }

  if (!parsedOutput) return null;

  // A saved tool (`tool__<name>`): what the script printed, or why it failed and how to fix it,
  // then any approval cards its account requests are waiting on. A failure says so in the red card.
  if (toolName.startsWith('tool__') && typeof parsedOutput.success === 'boolean') {
    const text = savedToolContent(parsedOutput);
    const printed = <RichContentRenderer title={toolName} content={text} plainText />;
    if (parsedOutput.success) return withAccountApprovals(printed, parsedOutput);
    return withAccountApprovals(
      <>
        <ActionResultRenderer actionType="update" success={false} title={toolName} errorMessage={parsedOutput.error as string | undefined} />
        {text !== '' && printed}
      </>,
      parsedOutput,
    );
  }

  // git and gh: what it was asked and what it printed.
  if (isCommandResult(toolName, parsedOutput)) {
    return <CommandResultRenderer toolName={toolName} input={parsedInput} output={parsedOutput} />;
  }

  const plainCardOnly = hidesTypedText(toolName);
  const details = plainCardOnly ? null : <ToolDetails title="Input" values={parsedInput} />;

  // Generic success/failure for any tool exposing a boolean `success`, with what
  // was asked and what came back: "Success" alone says nothing about what was done.
  if (typeof parsedOutput.success === 'boolean') {
    const shown = maskSecrets({ title: parsedOutput.title || parsedOutput.name, message: parsedOutput.message, error: parsedOutput.error }) as { title?: string; message?: string; error?: string };
    return (
      <>
        <ActionResultRenderer actionType="update" success={parsedOutput.success} title={shown.title} message={shown.message} errorMessage={shown.error} />
        {details}
        {!plainCardOnly && <ToolDetails title="Result" values={parsedOutput} hide={SHOWN_ON_ACTION_CARD} />}
      </>
    );
  }

  // Raw output fallback for unhandled shapes (preserves debugging visibility).
  if (output != null) {
    const masked = maskSecrets(output);
    return (
      <>
        {details}
        <div className="rounded-lg border bg-card overflow-hidden my-2 shadow-sm">
          <div className="px-3 py-2 bg-muted/30 border-b">
            <span className="text-sm font-medium text-muted-foreground">Result</span>
          </div>
          <pre className="p-3 text-xs overflow-auto max-h-[300px] bg-muted/20">
            <code>{typeof masked === 'string' ? masked : JSON.stringify(masked, null, 2)}</code>
          </pre>
        </div>
      </>
    );
  }

  return null;
}
