/**
 * WHAT A MODEL MAY BE SHOWN of the person's drives (POL-8, ADR 0009 I6), for content a turn puts in the prompt itself.
 * The tools ask the same question at their own boundary (`actor-permissions.ts`), and the answer comes from there.
 *
 * The model is the one the run RESOLVED (`toolModelContext`). When the rules cannot be read, the content is left out.
 */
import type { UIMessage } from 'ai';
import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { getMemberDriveReach } from '@pagespace/lib/permissions/member-drives';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { driveReadableByModel, drivesReadableByModel, pageReadableByModel, type ModelRunFields } from '@/lib/ai/tools/actor-permissions';
import { ASK_USER_TOOL_NAME } from '@/lib/ai/tools/ask-user-tools';
import type { LocationContext } from '@/lib/ai/shared/chat-types';
import { findBuiltinAgentOwner } from './imago-agent-context';
import type { LocationAgentAccess } from './location-prompt';

/** In a list of drives or agents, when some were left out for the run's model. */
export const SOME_DRIVES_NOT_AVAILABLE = "Some workspaces aren't available with this model.";
/** In such a list, on the person's own key: it carries no organization's content, whatever the model (ADR 0009 I6). */
export const ORG_DRIVES_NOT_ON_OWN_KEY = "Workspaces of an organization aren't available here: this conversation runs on the person's own OpenRouter key, which never carries an organization's content.";
/** In such a list, when the rules could not be read: the model is not to blame, and another would not help. */
export const DRIVE_RULES_NOT_CHECKED = "The model rules of some workspaces couldn't be checked just now, so those workspaces aren't listed.";

/** Those of `driveIds` that belong to no organization; none when that cannot be read. */
async function withoutOrganization(driveIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (driveIds.length === 0) return new Set();
  try {
    const rows = await db.select({ id: drives.id, orgId: drives.orgId }).from(drives).where(inArray(drives.id, [...driveIds]));
    return new Set(rows.filter(({ orgId }) => orgId === null).map(({ id }) => id));
  } catch {
    return new Set();
  }
}

/**
 * The drives of a list the run's model may be shown, and the line that says some were left out. A drive known to have no
 * organization (`orgId: null`) has no model rules: it is always listed, and nothing is read for it. A caller that does
 * not know leaves `orgId` out.
 */
export async function drivesForModel<D extends { id: string; orgId?: string | null }>(
  drives: D[],
  run: ModelRunFields | undefined,
): Promise<{ drives: D[]; note: string | null }> {
  const governed = drives.filter((drive) => drive.orgId !== null);
  if (!run || governed.length === 0) return { drives, note: null };
  const leftOut = run.modelKeySource === 'user_key' ? ORG_DRIVES_NOT_ON_OWN_KEY : SOME_DRIVES_NOT_AVAILABLE;
  try {
    const readable = await drivesReadableByModel(run, governed.map((drive) => drive.id));
    const shown = drives.filter((drive) => drive.orgId === null || readable.has(drive.id));
    return { drives: shown, note: shown.length < drives.length ? leftOut : null };
  } catch (error) {
    loggers.ai.warn('Drives left out of a list: their model rules could not be read', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    const free = await withoutOrganization(governed.filter((drive) => drive.orgId === undefined).map((drive) => drive.id));
    const shown = drives.filter((drive) => drive.orgId === null || free.has(drive.id));
    return { drives: shown, note: shown.length < drives.length ? DRIVE_RULES_NOT_CHECKED : null };
  }
}

/**
 * Whether the run's model may be shown content of EVERY drive the person is a member of. A summary names no drive, so it
 * may hold content of any of them: the rule a voice call's replayed history follows. A drive whose organization's
 * sign-in policy the actor's credential fails counts as one that may not be shown. False when it cannot be read.
 */
export async function allMemberDrivesReadable(actor: AccessActor, run: ModelRunFields): Promise<boolean> {
  try {
    const { memberOf, signInRefused } = await getMemberDriveReach(actor, { includeTrashed: true });
    if (signInRefused) return false;
    const readable = await drivesReadableByModel(run, memberOf);
    return memberOf.every((driveId) => readable.has(driveId));
  } catch (error) {
    loggers.ai.warn('Summary left out: the model rules could not be read', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return false;
  }
}

/** Why the assistant may not use the drive in view on this turn; undefined when it may, or none is in view. */
export async function closedDriveInView(
  location: LocationContext | null,
  excludedDriveIds: ReadonlySet<string>,
  run: ModelRunFields | undefined,
): Promise<LocationAgentAccess | undefined> {
  const driveId = location?.currentDrive?.id;
  const pageId = location?.currentPage?.id;
  if (driveId && excludedDriveIds.has(driveId)) return { kind: 'excluded' };
  if (!run || (!driveId && !pageId)) return undefined;
  try {
    // An older client may name a page and no drive, or a drive the page is not in: the page's own drive counts too.
    const readable = await Promise.all([
      driveId ? driveReadableByModel(run, driveId) : true,
      pageId ? pageReadableByModel(run, pageId) : true,
    ]);
    if (readable.every(Boolean)) return undefined;
    return { kind: run.modelKeySource === 'user_key' ? 'org_on_own_key' : 'model_not_allowed' };
  } catch (error) {
    loggers.ai.warn('Drive in view left out: its model rules could not be read', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return { kind: 'rules_not_checked' };
  }
}

/** In place of what a call was given and returned. As for a trimmed call (context-window.ts), a change it made stands. */
export const RESULT_NOT_SHOWN = "This call already ran: do not repeat a change it made; read the current state again if you need it. Its input and result aren't shown with the model this conversation runs on now.";

/** Page and drive ids are cuid2: 24 characters, a letter first. */
const ID = /(?<![a-z0-9])[a-z][a-z0-9]{23}(?![a-z0-9])/g;
/** What can stand right before an id and end in a letter or digit: a terminal colour code, a percent code, a JSON escape. */
const CODE = /(?:\x1b|\\(?:u001b|x1b|033|e))\[[0-9;:?]*[a-z]|%[0-9a-f]{2}|\\(?:[bfnrt]|u[0-9a-f]{4})/gi;

/** Every id in the strings of `value`, keys included. */
function idsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value, value.replace(CODE, ' ')].flatMap((text) => text.match(ID) ?? []);
  if (Array.isArray(value)) return value.flatMap(idsIn);
  return typeof value === 'object' && value !== null ? Object.entries(value).flatMap(idsIn) : [];
}

/** Those of `ids` that are a page or drive the run's model may not be shown; all of them when that cannot be read. */
async function unreadableIds(run: ModelRunFields, ids: readonly string[]): Promise<ReadonlySet<string>> {
  try {
    const [pageRows, driveRows] = await Promise.all([
      db.select({ id: pages.id, driveId: pages.driveId }).from(pages).where(inArray(pages.id, [...ids])),
      db.select({ id: drives.id }).from(drives).where(inArray(drives.id, [...ids])),
    ]);
    const found = [...pageRows, ...driveRows.map(({ id }) => ({ id, driveId: id }))];
    const readable = await drivesReadableByModel(run, found.map(({ driveId }) => driveId));
    return new Set(found.filter(({ driveId }) => !readable.has(driveId)).map(({ id }) => id));
  } catch (error) {
    loggers.ai.warn('Earlier tool results left out: their model rules could not be read', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return new Set(ids);
  }
}

/** What one earlier tool call was given and what it returned. */
export interface EarlierCall {
  toolName: string;
  content: unknown;
}

/**
 * Which of these earlier calls the run's model may not be shown. A tool ran under the model of ITS turn: a call is closed
 * when it names a page or drive this run's model may not be shown. A question to the person and their answer stay.
 */
export async function closedCalls(calls: readonly EarlierCall[], run: ModelRunFields): Promise<boolean[]> {
  const named = calls.map(({ toolName, content }) => (toolName === ASK_USER_TOOL_NAME ? [] : idsIn(content)));
  const ids = [...new Set(named.flat())];
  if (ids.length === 0) return calls.map(() => false);
  const unreadable = await unreadableIds(run, ids);
  return named.map((own) => own.some((id) => unreadable.has(id)));
}

/** The entries of a stored `toolCalls` or `toolResults` column, a list or the JSON of one; null when it is neither. */
function storedEntries(stored: unknown): unknown[] | null {
  if (stored === null || stored === undefined || stored === '') return [];
  if (typeof stored !== 'string') return Array.isArray(stored) ? stored : null;
  try {
    return storedEntries(JSON.parse(stored) ?? []);
  } catch {
    return null;
  }
}

/** Whether the run's model may not be shown a call these messages stored; true when a column cannot be read. */
export async function anyStoredCallClosed(
  rows: ReadonlyArray<{ toolCalls: unknown; toolResults: unknown }>,
  run: ModelRunFields,
): Promise<boolean> {
  const calls: EarlierCall[] = [];
  for (const entries of rows.flatMap((row) => [storedEntries(row.toolCalls), storedEntries(row.toolResults)])) {
    if (entries === null) return true;
    calls.push(...entries.map((entry) => ({ toolName: String((entry as { toolName?: unknown } | null)?.toolName ?? ''), content: entry })));
  }
  return (await closedCalls(calls, run)).includes(true);
}

type ToolPart = UIMessage['parts'][number] & { toolName?: string; input?: unknown; output?: unknown; errorText?: unknown };

const isToolPart = (part: UIMessage['parts'][number]): part is ToolPart =>
  part.type === 'dynamic-tool' || part.type.startsWith('tool-');

const callOf = (part: ToolPart): EarlierCall => ({
  toolName: part.toolName ?? part.type.slice('tool-'.length),
  content: [part.input, part.output, part.errorText],
});

/**
 * The history as the run's model may be shown it: a closed call stays, what it was given and returned does not. Text the
 * person or the assistant wrote names no drive, and stays. `withheld` says whether anything was left out.
 */
export async function historyForModel(history: UIMessage[], run: ModelRunFields): Promise<{ history: UIMessage[]; withheld: boolean }> {
  const parts = history.flatMap((message) => message.parts.filter(isToolPart));
  const closed = await closedCalls(parts.map(callOf), run);
  const left = new Set<UIMessage['parts'][number]>(parts.filter((_, index) => closed[index]));
  if (left.size === 0) return { history, withheld: false };
  return {
    withheld: true,
    history: history.map((message) => ({
      ...message,
      parts: message.parts.map((part) => (left.has(part) ? {
        ...part,
        ...('input' in part && { input: {} }),
        ...('output' in part && { output: { note: RESULT_NOT_SHOWN } }),
        ...('errorText' in part && { errorText: RESULT_NOT_SHOWN }),
      } as typeof part : part)),
    })),
  };
}

/** Whether an agent reads all of the person's drives: an Imago agent, or one given the person's own reach. True when that cannot be read. */
async function readsAllDrives(agent: { id: string; userScopedAccess: boolean }): Promise<boolean> {
  if (agent.userScopedAccess) return true;
  try {
    return (await findBuiltinAgentOwner(agent.id)) !== null;
  } catch (error) {
    loggers.ai.warn('Summary judged as one of an agent that reads every drive: the agent could not be looked up', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return true;
  }
}

/**
 * `historyForModel` with the rule for the chat's stored summary, which names nothing it was made from. The whole stored
 * history is judged, the part the summary condenses too: a call left out there speaks for the summary, also for a page
 * shared from a drive the person is no member of. When the chat's agent reads all of the person's drives, each of them
 * has a say as well. Only a model that may see both may add to it (`turnModelOnly`).
 */
export async function chatForModel(
  history: UIMessage[],
  agent: { id: string; userScopedAccess: boolean },
  actor: AccessActor,
  run: ModelRunFields,
) {
  const shown = await historyForModel(history, run);
  return {
    ...shown,
    maySeeSummary: async () => !shown.withheld && (!(await readsAllDrives(agent)) || (await allMemberDrivesReadable(actor, run))),
  };
}
