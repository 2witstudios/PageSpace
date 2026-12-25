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
import { driveReadableByModel, pageReadableByModel, type ModelRunFields } from '@/lib/ai/tools/actor-permissions';
import type { LocationContext } from '@/lib/ai/shared/chat-types';
import type { LocationAgentAccess } from './location-prompt';

/** The drives among `driveIds` the run's model may be shown. Throws when the rules cannot be read. */
export async function drivesReadableByModel(run: ModelRunFields, driveIds: readonly string[]): Promise<ReadonlySet<string>> {
  const unique = [...new Set(driveIds)];
  const readable = await Promise.all(unique.map((driveId) => driveReadableByModel(run, driveId)));
  return new Set(unique.filter((_, index) => readable[index]));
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
    return { kind: 'model_not_allowed' };
  }
}

const CONTENT_NOT_AVAILABLE = "This earlier result isn't available with the model this conversation runs on now.";

/** Page and drive ids are cuid2: 24 characters, a letter first. */
const ID = /(?<![a-z0-9])[a-z][a-z0-9]{23}(?![a-z0-9])/g;

type ToolPart = UIMessage['parts'][number] & { input?: unknown; output?: unknown; errorText?: unknown };

const isToolPart = (part: UIMessage['parts'][number]): part is ToolPart =>
  part.type === 'dynamic-tool' || part.type.startsWith('tool-');

const idsIn = ({ input, output, errorText }: ToolPart): string[] =>
  (JSON.stringify([input, output, errorText]) ?? '').match(ID) ?? [];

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

/**
 * The history as the run's model may be shown it. A tool ran under the model of ITS turn; when that names a page or
 * drive this turn's model may not be shown, the call stays and what it was given and returned does not. Text the
 * person or the assistant wrote names no drive, and stays.
 */
export async function historyForModel(history: UIMessage[], run: ModelRunFields): Promise<UIMessage[]> {
  const ids = [...new Set(history.flatMap((message) => message.parts.filter(isToolPart).flatMap(idsIn)))];
  if (ids.length === 0) return history;
  const unreadable = await unreadableIds(run, ids);
  if (unreadable.size === 0) return history;
  return history.map((message) => ({
    ...message,
    parts: message.parts.map((part) => {
      if (!isToolPart(part) || !idsIn(part).some((id) => unreadable.has(id))) return part;
      return {
        ...part,
        ...('input' in part && { input: {} }),
        ...('output' in part && { output: { success: false, error: CONTENT_NOT_AVAILABLE } }),
        ...('errorText' in part && { errorText: CONTENT_NOT_AVAILABLE }),
      } as typeof part;
    }),
  }));
}
