/**
 * Agent tools for MANAGING callable tools: `create_tool`, `update_tool`,
 * `delete_tool`, `list_tools`.
 *
 * A callable tool is a script an agent wrote and tested, registered with a
 * name, a description and an input schema so any permitted agent calls it as
 * `tool__<name>` with typed input instead of re-copying the script into a
 * sandbox. The tool runs an immutable, versioned SNAPSHOT of its source CODE
 * page: editing the page changes nothing until someone allowed to manage the
 * tool calls `update_tool` with `republish: true`, and any earlier version can
 * be made current again with `rollbackToVersion`.
 *
 * Scope and rights mirror commands (`command-tools.ts`): a personal tool is
 * its owner's; a drive tool is shared with the drive's members and managed by
 * its owner and admins only. Publishing code into a drive is therefore never
 * something an editor of the source page can do on their own.
 *
 * This file is the factory, with storage and permission checks injected, so
 * it is unit-tested with fakes; `callable-tool-tools-runtime.ts` binds the
 * database.
 */
import { tool, type Tool } from 'ai';
import { SANDBOX_MAX_TIMEOUT_MS } from '@pagespace/lib/services/sandbox/execution-policy';
import { z } from 'zod';
import {
  CALLABLE_TOOL_RUNTIMES,
  callableToolKey,
  inferRuntime,
  validateCallableToolDescription,
  validateCallableToolName,
  validateToolAccounts,
  validateToolCode,
  type CallableToolRuntime,
} from '@pagespace/lib/callable-tools/callable-tool-core';
import { compileToolInputSchema } from '@pagespace/lib/callable-tools/input-schema';
import type { ToolExecutionContext } from '../core/types';

export type CallableToolScope = { userId: string; driveId: null } | { userId: null; driveId: string };

export interface CallableToolRecord {
  id: string;
  userId: string | null;
  driveId: string | null;
  name: string;
  description: string;
  sourcePageId: string | null;
  environmentId: string | null;
  timeoutMs: number | null;
  /** Account ids the script calls through the account relay (ADR 0012); null = none. */
  accounts: string[] | null;
  currentVersion: number;
  enabled: boolean;
  runCount: number;
  failureCount: number;
  lastRunAt: Date | null;
  lastError: string | null;
}

export interface CallableToolVersionRecord {
  version: number;
  runtime: CallableToolRuntime;
  code: string;
  codeSha256: string;
  inputSchema: unknown;
  sourcePageId: string | null;
  createdAt: Date;
}

export interface NewCallableToolVersion {
  runtime: CallableToolRuntime;
  code: string;
  codeSha256: string;
  inputSchema: unknown;
  sourcePageId: string;
  publishedById: string;
}

export interface CallableToolSourcePage {
  id: string;
  driveId: string;
  title: string;
  type: string;
  content: string;
  isTrashed: boolean;
}

export type CallableToolPatch = Partial<
  Pick<CallableToolRecord, 'description' | 'enabled' | 'environmentId' | 'timeoutMs' | 'accounts' | 'currentVersion' | 'sourcePageId'>
>;

export interface CallableToolStore {
  findTool(id: string): Promise<CallableToolRecord | null>;
  nameTaken(scope: CallableToolScope, name: string): Promise<boolean>;
  createTool(
    tool: CallableToolScope & {
      name: string;
      description: string;
      sourcePageId: string;
      environmentId: string | null;
      timeoutMs: number | null;
      accounts: string[] | null;
      createdById: string;
    },
    version: NewCallableToolVersion,
  ): Promise<CallableToolRecord>;
  /** Append the next version and make it current, atomically; returns the new version number. */
  /**
   * Publish the next version. `basedOn` is the version the new one inherited its schema and
   * runtime from; the store refuses (throws) when the tool's current version is no longer that
   * one, so a publish never silently replaces a concurrent change it did not ask to make.
   */
  publishVersion(
    toolId: string, version: NewCallableToolVersion, patch: CallableToolPatch, basedOn: number,
  ): Promise<{ tool: CallableToolRecord; version: number }>;
  updateTool(id: string, patch: CallableToolPatch): Promise<CallableToolRecord>;
  deleteTool(id: string): Promise<void>;
  findVersion(toolId: string, version: number): Promise<CallableToolVersionRecord | null>;
  listVersions(toolId: string): Promise<Omit<CallableToolVersionRecord, 'code' | 'inputSchema'>[]>;
  listTools(input: { userId: string; driveIds: readonly string[] }): Promise<CallableToolRecord[]>;
  loadSourcePage(pageId: string): Promise<CallableToolSourcePage | null>;
}

export interface CallableToolAccess {
  canViewPage(context: ToolExecutionContext, pageId: string): Promise<boolean>;
  /** Not kept out of the drive here, and its owner or an admin. */
  canManageDrive(context: ToolExecutionContext, driveId: string): Promise<boolean>;
  driveDenied(context: ToolExecutionContext, driveId: string): Promise<boolean>;
  memberDriveIds(context: ToolExecutionContext): Promise<string[]>;
}

export interface CallableToolManagementDeps {
  store: CallableToolStore;
  access: CallableToolAccess;
  hashCode(code: string): string;
}

const NOT_FOUND = 'Tool not found';

const inputSchemaField = z
  .record(z.string(), z.unknown())
  .describe(
    'JSON Schema for the tool input: { "type": "object", "properties": { name: { "type": "string"|"number"|"integer"|"boolean"|"array", "description": ..., "enum"?: [...], "items"?: {...} } }, "required": [...] }. ' +
      'Flat only: no nested objects. The script receives the validated input as JSON on stdin.',
  );

const accountsField = z
  .array(z.string())
  .describe(
    'Account ids (from list_accounts) the script calls: it POSTs the http_request JSON ({accountId, method, url, headers?, body?}) to $PAGESPACE_ACCOUNTS_URL. ' +
      'Each run passes them to bash as accounts, so every request is checked against the CALLER\'s own account permissions and approvals; the key never reaches the script.',
  );

/** Validated, or null when the tool calls no account. */
function accountsOrThrow(accounts: string[] | null | undefined): string[] | null {
  if (accounts === undefined || accounts === null) return null;
  const check = validateToolAccounts(accounts);
  if (!check.valid) throw new Error(check.error);
  return accounts;
}

function readContext(options: unknown): ToolExecutionContext {
  const context = (options as { experimental_context?: ToolExecutionContext })?.experimental_context;
  if (!context?.userId) throw new Error('User authentication required');
  return context;
}

/** Clamped to what the runner will honour anyway, so an out-of-range value never reaches the int column. */
function clampTimeout(timeoutMs: number | null): number | null {
  return timeoutMs === null ? null : Math.min(timeoutMs, SANDBOX_MAX_TIMEOUT_MS);
}

function scopeOf(record: CallableToolRecord): 'user' | 'drive' {
  return record.userId !== null ? 'user' : 'drive';
}

function summarize(record: CallableToolRecord) {
  return {
    toolId: record.id,
    name: record.name,
    callAs: callableToolKey(record.name),
    description: record.description,
    scope: scopeOf(record),
    driveId: record.driveId,
    sourcePageId: record.sourcePageId,
    environmentId: record.environmentId,
    accounts: record.accounts,
    version: record.currentVersion,
    enabled: record.enabled,
    runs: record.runCount,
    failures: record.failureCount,
    lastRunAt: record.lastRunAt?.toISOString() ?? null,
    lastError: record.lastError,
  };
}

export function createCallableToolManagementTools(deps: CallableToolManagementDeps): {
  create_tool: Tool;
  update_tool: Tool;
  delete_tool: Tool;
  list_tools: Tool;
} {
  const { store, access } = deps;

  /** The tool, if this caller may manage it; one refusal for every reason a stranger could probe. */
  async function loadForManage(context: ToolExecutionContext, toolId: string): Promise<CallableToolRecord> {
    const record = await store.findTool(toolId);
    if (!record) throw new Error(NOT_FOUND);
    if (record.userId !== null) {
      if (record.userId !== context.userId) throw new Error(NOT_FOUND);
      return record;
    }
    const driveId = record.driveId as string;
    if (await access.driveDenied(context, driveId)) throw new Error(NOT_FOUND);
    if (!(await access.canManageDrive(context, driveId))) {
      throw new Error('Only the drive owner or admins can change drive tools');
    }
    return record;
  }

  /** Snapshot the source page into a new version's code, or say exactly why not. */
  async function snapshot(
    context: ToolExecutionContext,
    pageId: string,
    toolDriveId: string | null,
    runtime: CallableToolRuntime | undefined,
  ): Promise<{ code: string; runtime: CallableToolRuntime; codeSha256: string }> {
    const page = await store.loadSourcePage(pageId);
    if (!page || !(await access.canViewPage(context, pageId))) throw new Error('Source page not found');
    if (page.isTrashed) throw new Error('The source page is in the trash');
    if (page.type !== 'CODE') {
      throw new Error('The source must be a CODE page holding the script (create_page type CODE, then copy_content the tested file into it)');
    }
    if (toolDriveId !== null && page.driveId !== toolDriveId) {
      throw new Error("A drive tool's source page must be in the same drive");
    }
    const resolvedRuntime = runtime ?? inferRuntime(page.title);
    if (!resolvedRuntime) {
      throw new Error(`Cannot tell the runtime from the page title "${page.title}": pass runtime (${CALLABLE_TOOL_RUNTIMES.join(', ')}) or name the page with .py, .mjs/.js or .sh`);
    }
    const codeCheck = validateToolCode(page.content);
    if (!codeCheck.valid) throw new Error(codeCheck.error);
    return { code: page.content, runtime: resolvedRuntime, codeSha256: deps.hashCode(page.content) };
  }

  function compileOrThrow(inputSchema: unknown): void {
    const compiled = compileToolInputSchema(inputSchema);
    if (!compiled.ok) throw new Error(compiled.error);
  }

  return {
    create_tool: tool({
      description:
        'Turn a script you wrote and TESTED into a reusable tool that you and other agents call by name with typed input, instead of re-copying the script next time. ' +
        'Save the script as a CODE page first (title with its extension, e.g. dedupe_leads.py). The script reads its input as JSON from stdin and prints its result to stdout (JSON preferred); a non-zero exit is reported as a failure. ' +
        'The tool runs a snapshot of the page in the caller\'s own sandbox or computer (or in environmentId, for tools that need saved state), with the same limits and approvals as bash. ' +
        'A script that calls an API with a connected account lists it in accounts and calls it through $PAGESPACE_ACCOUNTS_URL, exactly as when you tested it with bash. ' +
        'Test the script with sample input BEFORE saving; the saved tool is callable as tool__<name> from the next message. Personal tools are yours; drive tools are shared with the drive and need owner or admin. Ask the user before saving a tool they did not ask for.',
      inputSchema: z.object({
        name: z.string().describe('lower snake_case, e.g. "dedupe_leads". Agents call it as tool__<name>.'),
        description: z.string().describe('What it does, its input and output, and when to use it (max 1024 chars). This is how agents find it.'),
        sourcePageId: z.string().describe('The CODE page holding the script.'),
        inputSchema: inputSchemaField,
        runtime: z.enum(['python', 'node', 'bash']).optional().describe('Omit to infer from the page title extension.'),
        driveId: z.string().optional().describe('Share with this drive (owner/admin only). Omit for a personal tool.'),
        environmentId: z.string().optional().describe('Run in this persistent environment (copy the id from list_environments) when the tool needs installed packages or files that outlive a conversation. Omit to run on the caller\'s machine for the conversation.'),
        timeoutMs: z.number().int().positive().optional().describe('Per-run timeout; omit for the default. Clamped to the sandbox maximum.'),
        accounts: accountsField.optional(),
      }),
      execute: async (input, options) => {
        const context = readContext(options);
        const nameCheck = validateCallableToolName(input.name);
        if (!nameCheck.valid) throw new Error(nameCheck.error);
        const descriptionCheck = validateCallableToolDescription(input.description);
        if (!descriptionCheck.valid) throw new Error(descriptionCheck.error);
        compileOrThrow(input.inputSchema);
        const accounts = accountsOrThrow(input.accounts);

        const driveId = input.driveId ?? null;
        if (driveId !== null) {
          if (await access.driveDenied(context, driveId)) throw new Error('Drive not found');
          if (!(await access.canManageDrive(context, driveId))) {
            throw new Error('Only the drive owner or admins can create drive tools; omit driveId for a personal tool');
          }
        }
        const scope: CallableToolScope = driveId !== null ? { userId: null, driveId } : { userId: context.userId, driveId: null };
        if (await store.nameTaken(scope, input.name)) {
          throw new Error(`A tool named "${input.name}" already exists here; update it with update_tool instead`);
        }
        const snap = await snapshot(context, input.sourcePageId, driveId, input.runtime);
        const created = await store.createTool(
          {
            ...scope,
            name: input.name,
            description: input.description,
            sourcePageId: input.sourcePageId,
            environmentId: input.environmentId ?? null,
            timeoutMs: clampTimeout(input.timeoutMs ?? null),
            accounts,
            createdById: context.userId,
          },
          { ...snap, inputSchema: input.inputSchema, sourcePageId: input.sourcePageId, publishedById: context.userId },
        );
        return {
          success: true,
          ...summarize(created),
          message:
            `Saved ${callableToolKey(created.name)} v${created.currentVersion}. It is callable from the next message on ` +
            "(this turn's tool list is already fixed), so do not search for it now. " +
            'It runs this snapshot: after editing the source page, publish the change with update_tool({ toolId, republish: true }).',
        };
      },
    }),

    update_tool: tool({
      description:
        'Change a saved tool. republish: true snapshots the source page again as a new version (do this after fixing the script). ' +
        'A new inputSchema or sourcePageId also publishes a new version. rollbackToVersion makes an earlier version current again. ' +
        'description, enabled, environmentId, timeoutMs and accounts (null clears any of the last three) change in place. Use list_tools to find tool ids and versions.',
      inputSchema: z.object({
        toolId: z.string(),
        description: z.string().optional(),
        republish: z.boolean().optional(),
        inputSchema: inputSchemaField.optional(),
        sourcePageId: z.string().optional(),
        runtime: z.enum(['python', 'node', 'bash']).optional(),
        rollbackToVersion: z.number().int().positive().optional(),
        enabled: z.boolean().optional(),
        environmentId: z.string().nullable().optional(),
        timeoutMs: z.number().int().positive().nullable().optional(),
        accounts: accountsField.nullable().optional(),
      }),
      execute: async (input, options) => {
        const context = readContext(options);
        const publishes = input.republish === true || input.inputSchema !== undefined ||
          input.sourcePageId !== undefined || input.runtime !== undefined;
        if (publishes && input.rollbackToVersion !== undefined) {
          throw new Error('rollbackToVersion cannot be combined with publishing a new version');
        }
        const changesInPlace = input.description !== undefined || input.enabled !== undefined ||
          input.environmentId !== undefined || input.timeoutMs !== undefined || input.accounts !== undefined;
        if (!publishes && input.rollbackToVersion === undefined && !changesInPlace) {
          throw new Error('Nothing to change: pass republish, inputSchema, sourcePageId, runtime, rollbackToVersion, description, enabled, environmentId, timeoutMs or accounts');
        }
        if (input.description !== undefined) {
          const check = validateCallableToolDescription(input.description);
          if (!check.valid) throw new Error(check.error);
        }
        if (input.inputSchema !== undefined) compileOrThrow(input.inputSchema);
        const accounts = input.accounts === undefined ? undefined : accountsOrThrow(input.accounts);

        const record = await loadForManage(context, input.toolId);
        const patch: CallableToolPatch = {
          ...(input.description !== undefined && { description: input.description }),
          ...(input.enabled !== undefined && { enabled: input.enabled }),
          ...(input.environmentId !== undefined && { environmentId: input.environmentId }),
          ...(input.timeoutMs !== undefined && { timeoutMs: clampTimeout(input.timeoutMs) }),
          ...(accounts !== undefined && { accounts }),
        };

        if (publishes) {
          const current = await store.findVersion(record.id, record.currentVersion);
          const sourcePageId = input.sourcePageId ?? record.sourcePageId;
          if (!sourcePageId) throw new Error('The source page was deleted: pass sourcePageId with the script\'s CODE page');
          const runtime = input.runtime ?? (input.sourcePageId === undefined ? current?.runtime : undefined);
          const snap = await snapshot(context, sourcePageId, record.driveId, runtime);
          const published = await store.publishVersion(
            record.id,
            {
              ...snap,
              inputSchema: input.inputSchema ?? current?.inputSchema ?? { type: 'object', properties: {} },
              sourcePageId,
              publishedById: context.userId,
            },
            { ...patch, sourcePageId },
            record.currentVersion,
          );
          return {
            success: true,
            ...summarize(published.tool),
            message: `Published ${callableToolKey(record.name)} v${published.version}: the next call runs it (a changed input schema applies from the next message).`,
          };
        }

        if (input.rollbackToVersion !== undefined) {
          const target = await store.findVersion(record.id, input.rollbackToVersion);
          if (!target) throw new Error(`Version ${input.rollbackToVersion} does not exist; list_tools with toolId shows the versions`);
          patch.currentVersion = target.version;
        }
        const updated = await store.updateTool(record.id, patch);
        return {
          success: true,
          ...summarize(updated),
          message: input.rollbackToVersion !== undefined
            ? `${callableToolKey(record.name)} now runs v${updated.currentVersion}.`
            : `Updated ${callableToolKey(record.name)}.`,
        };
      },
    }),

    delete_tool: tool({
      description: 'Delete a saved tool and all its versions. The source CODE page is kept. To stop it being called without losing it, use update_tool with enabled: false instead.',
      inputSchema: z.object({ toolId: z.string() }),
      execute: async ({ toolId }, options) => {
        const context = readContext(options);
        const record = await loadForManage(context, toolId);
        await store.deleteTool(record.id);
        return { success: true, name: record.name, message: `Deleted ${callableToolKey(record.name)}. Its source page is unchanged.` };
      },
    }),

    list_tools: tool({
      description:
        'List saved tools you can call — your personal tools and those of drives you belong to — with their version, health (runs, failures, last error) and source page. ' +
        'Pass toolId to also see its version history.',
      inputSchema: z.object({
        driveId: z.string().optional().describe('Only your personal tools plus this drive\'s.'),
        toolId: z.string().optional().describe('Show this tool with its versions.'),
      }),
      execute: async ({ driveId, toolId }, options) => {
        const context = readContext(options);
        const memberDriveIds = await access.memberDriveIds(context);
        if (toolId) {
          const record = await store.findTool(toolId);
          const visible = record && (record.userId === context.userId ||
            (record.driveId !== null && memberDriveIds.includes(record.driveId)));
          if (!record || !visible) throw new Error(NOT_FOUND);
          const versions = await store.listVersions(record.id);
          return {
            tool: summarize(record),
            versions: versions.map((v) => ({
              version: v.version,
              runtime: v.runtime,
              codeSha256: v.codeSha256,
              publishedAt: v.createdAt.toISOString(),
              current: v.version === record.currentVersion,
            })),
          };
        }
        if (driveId && !memberDriveIds.includes(driveId)) {
          throw new Error('Drive not found or you are not a member of that drive');
        }
        const tools = await store.listTools({ userId: context.userId, driveIds: driveId ? [driveId] : memberDriveIds });
        return { tools: tools.map(summarize), total: tools.length };
      },
    }),
  };
}
