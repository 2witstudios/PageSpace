/**
 * The pages a dream writes (SLP-3.3, SLP-3.4), through the existing page-write
 * path (`pageService`): each write is permission-checked for the dream's
 * owner, versioned, and logged in the activity chain as AI-generated
 * automation, exactly as an agent's own `create_page` / `replace_lines` are.
 *
 * Every page is associated with the dream (`recordPage`) before any content of the dream lands in it: a new page is
 * created empty, associated, then written.
 *
 *   - **Agent Memory**, the agent's "Agent Memory" child page: created when
 *     missing, otherwise rewritten against the revision the dream read, so an
 *     edit the owner makes mid-dream wins and the dream's rewrite is dropped.
 *   - **The journal**, `Dreams/<YYYY-MM-DD>` under the agent: a private
 *     DOCUMENT (the owner of the drive sees it; other members of a shared
 *     drive do not, since it retells the owner's own conversations). A second
 *     dream on the same local date appends to that day's page.
 */

import { db } from '@pagespace/db/db';
import { and, asc, eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { PageType } from '@pagespace/lib/utils/enums';
import { pageService } from '@/services/api/page-service';
import type { PageMutationContext } from '@/services/api/page-mutation-service';
import { MEMORY_PAGE_TITLE } from '@/lib/ai/core/agent-memory';
import { dreamWriteActor } from './dream-actor';
import { markdownToHtml } from './dream-memory-policy';
import { DREAMS_FOLDER_TITLE, appendJournalEntry } from './dream-journal-format';

export interface DreamWriteContext {
  agentId: string;
  agentDriveId: string;
  ownerId: string;
  dreamId: string;
  provider: string;
  model: string;
  /**
   * Associates a page with this dream (its `agent_dreams` row) BEFORE the dream's content is written to it, so the
   * dream's org provenance governs the page from the first moment it restates anything (D-OW-62). A write that then
   * fails leaves the association, which only over-attributes (withholds), never leaks.
   */
  recordPage: (kind: 'memory' | 'journal', pageId: string) => Promise<void>;
}

function mutationContext(input: DreamWriteContext): Omit<PageMutationContext, 'userId'> {
  return {
    isAiGenerated: true,
    aiProvider: input.provider,
    aiModel: input.model,
    changeGroupType: 'automation',
    metadata: { source: 'agent-dream', dreamId: input.dreamId, agentPageId: input.agentId },
  };
}

async function findChild(parentId: string, title: string, type: PageType) {
  const [row] = await db
    .select({ id: pages.id, content: pages.content, contentMode: pages.contentMode, revision: pages.revision, contentRevision: pages.contentRevision, isPrivate: pages.isPrivate })
    .from(pages)
    .where(and(eq(pages.parentId, parentId), eq(pages.title, title), eq(pages.type, type), eq(pages.isTrashed, false)))
    .orderBy(asc(pages.createdAt))
    .limit(1);
  return row ?? null;
}

async function createChild(input: DreamWriteContext, params: { parentId: string; title: string; type: PageType; content?: string }): Promise<string> {
  const result = await pageService.createPage(
    dreamWriteActor(input.ownerId, input.agentDriveId),
    {
      title: params.title,
      type: params.type,
      driveId: input.agentDriveId,
      parentId: params.parentId,
      ...(params.content !== undefined && { content: params.content, contentMode: 'markdown' as const }),
    },
    { context: mutationContext(input) },
  );
  if (!result.success) throw new DreamWriteError(`create ${params.type} refused (${result.status})`);
  return result.page.id;
}

/** Write `content` to a page the dream created empty (and has already associated with itself). */
async function fillCreated(input: DreamWriteContext, pageId: string, content: string): Promise<void> {
  const result = await pageService.updatePage(
    pageId,
    dreamWriteActor(input.ownerId, input.agentDriveId),
    { content },
    { context: mutationContext(input) },
  );
  if (!result.success) throw new DreamWriteError(`write new page refused (${result.status})`);
}

/** A page write the page service refused: the dream fails with this, and nothing after it is written. */
export class DreamWriteError extends Error {}

/** The body to store for `markdown` in a page of `contentMode`. */
function bodyFor(markdown: string, contentMode: string): string {
  return contentMode === 'html' ? markdownToHtml(markdown) : markdown;
}

export type MemoryWriteResult =
  | { written: true; pageId: string; created: boolean }
  | { written: false; pageId: string | null; reason: 'unchanged' | 'edited_during_dream' | 'empty' };

/** The current Agent Memory page body, or '' when there is none. */
export async function readAgentMemory(agentId: string): Promise<{ pageId: string | null; content: string; contentRevision: number | null }> {
  const page = await findChild(agentId, MEMORY_PAGE_TITLE, PageType.DOCUMENT);
  return page ? { pageId: page.id, content: page.content ?? '', contentRevision: page.contentRevision } : { pageId: null, content: '', contentRevision: null };
}

/**
 * Write the consolidated memory. `read.contentRevision` is the content revision
 * the dream read its input at: content that moved on since is the owner's newer
 * edit, and wins. A rename or move alone does not count (content revision, not
 * page revision), so it does not discard the dream's consolidation.
 */
export async function writeAgentMemory(
  input: DreamWriteContext,
  markdown: string,
  read: { pageId: string | null; contentRevision: number | null },
): Promise<MemoryWriteResult> {
  if (!markdown.trim()) return { written: false, pageId: read.pageId, reason: 'empty' };

  const existing = await findChild(input.agentId, MEMORY_PAGE_TITLE, PageType.DOCUMENT);
  // The dream read a memory page that is no longer where it was (renamed, moved or trashed meanwhile): the owner
  // changed it, so the dream neither writes to it nor creates a second one from a stale reading.
  if (read.pageId && (!existing || existing.id !== read.pageId)) {
    return { written: false, pageId: read.pageId, reason: 'edited_during_dream' };
  }
  if (!existing) {
    const pageId = await createChild(input, { parentId: input.agentId, title: MEMORY_PAGE_TITLE, type: PageType.DOCUMENT, content: '' });
    await input.recordPage('memory', pageId);
    await fillCreated(input, pageId, markdown);
    return { written: true, pageId, created: true };
  }
  if (read.pageId !== existing.id || read.contentRevision !== existing.contentRevision) {
    return { written: false, pageId: existing.id, reason: 'edited_during_dream' };
  }
  const body = bodyFor(markdown, existing.contentMode);
  if (body === existing.content) return { written: false, pageId: existing.id, reason: 'unchanged' };
  await input.recordPage('memory', existing.id);

  const result = await pageService.updatePage(
    existing.id,
    dreamWriteActor(input.ownerId, input.agentDriveId),
    { content: body },
    // Content revision: the owner's edit since the dream read wins. Page revision, from the read just above: a rename
    // or move between finding the page and writing it refuses the write too.
    { expectedContentRevision: existing.contentRevision, expectedRevision: existing.revision, context: mutationContext(input) },
  );
  if (!result.success) {
    if (result.status === 409 || result.status === 428) return { written: false, pageId: existing.id, reason: 'edited_during_dream' };
    throw new DreamWriteError(`update Agent Memory refused (${result.status})`);
  }
  return { written: true, pageId: existing.id, created: false };
}

async function makePrivate(input: DreamWriteContext, pageId: string): Promise<void> {
  const result = await pageService.updatePage(
    pageId,
    dreamWriteActor(input.ownerId, input.agentDriveId),
    { isPrivate: true },
    { context: mutationContext(input) },
  );
  if (!result.success) throw new DreamWriteError(`make journal private refused (${result.status})`);
}

/** Write one dream's entry to `Dreams/<localDate>`, creating the folder and page as needed. Returns the page id. */
export async function writeJournalEntry(input: DreamWriteContext, localDate: string, entryMarkdown: string): Promise<string> {
  const folder = await findChild(input.agentId, DREAMS_FOLDER_TITLE, PageType.FOLDER);
  let folderId = folder?.id ?? null;
  if (folder && !folder.isPrivate) await makePrivate(input, folder.id);
  if (!folderId) {
    folderId = await createChild(input, { parentId: input.agentId, title: DREAMS_FOLDER_TITLE, type: PageType.FOLDER });
    await makePrivate(input, folderId);
  }

  const day = await findChild(folderId, localDate, PageType.DOCUMENT);
  if (!day) {
    const pageId = await createChild(input, { parentId: folderId, title: localDate, type: PageType.DOCUMENT, content: '' });
    await makePrivate(input, pageId);
    await input.recordPage('journal', pageId);
    await fillCreated(input, pageId, entryMarkdown);
    return pageId;
  }
  // A day page someone else created (or made shared) is made private before the owner's dream is written into it.
  if (!day.isPrivate) await makePrivate(input, day.id);
  await input.recordPage('journal', day.id);

  const existingMarkdown = day.contentMode === 'html' ? '' : day.content ?? '';
  const body = day.contentMode === 'html'
    ? `${day.content ?? ''}${markdownToHtml(`---\n\n${entryMarkdown}`)}`
    : appendJournalEntry(existingMarkdown, entryMarkdown);
  const result = await pageService.updatePage(
    day.id,
    dreamWriteActor(input.ownerId, input.agentDriveId),
    { content: body },
    { expectedContentRevision: day.contentRevision, context: mutationContext(input) },
  );
  if (!result.success) throw new DreamWriteError(`append journal refused (${result.status})`);
  return day.id;
}
