/** The page as one read of /api/pages/[id] answered it. A tree node has neither content nor revision. */
export interface DescriptionPage {
  content?: string | null;
  contentRevision?: number;
  contentMode?: 'html' | 'markdown';
}

export type DescriptionSeed =
  | { kind: 'skip' }
  | { kind: 'seed'; content: string; contentMode: 'html' | 'markdown'; contentRevision: number }
  | { kind: 'fetch' };

/**
 * How a task list description gets its first content. Only a real string with the revision read
 * alongside it seeds. Without the content, seeding '' lets the next autosave blank the stored
 * description; without the revision, the first save skips the conflict check and overwrites
 * whatever someone else saved meanwhile.
 */
export function resolveDescriptionSeed({
  cached,
  page,
}: {
  cached: { contentRevision?: number } | undefined;
  page: DescriptionPage;
}): DescriptionSeed {
  if (cached?.contentRevision !== undefined) return { kind: 'skip' };
  if (typeof page.content === 'string' && typeof page.contentRevision === 'number') {
    return {
      kind: 'seed',
      content: page.content,
      contentMode: page.contentMode ?? 'html',
      contentRevision: page.contentRevision,
    };
  }
  return { kind: 'fetch' };
}
