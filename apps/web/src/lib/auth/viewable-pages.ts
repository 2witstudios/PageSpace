import { canPrincipalViewPage, getPrincipalBatchPagePermissions, type AuthResult } from '@/lib/auth';

/** Which of `pageIds` the reader can open. A tool call has its own: `viewableByActor`. */
export type ReadViewablePages = (pageIds: string[]) => Promise<ReadonlySet<string>>;

export const viewableByPrincipal = (auth: AuthResult): ReadViewablePages => async (pageIds) => {
  const permissions = await getPrincipalBatchPagePermissions(auth, pageIds);
  return new Set(pageIds.filter((id) => permissions.get(id)?.canView));
};

/**
 * Whether the reader can open every one of `pageIds`, pages in the trash included: the batch read answers "no" for
 * those, so what it leaves is asked page by page.
 */
export async function canViewEvery(
  pageIds: string[],
  readViewable: ReadViewablePages,
  canViewPage: (pageId: string) => Promise<boolean>,
): Promise<boolean> {
  const viewable = await readViewable(pageIds);
  for (const id of pageIds) {
    if (!viewable.has(id) && !(await canViewPage(id))) return false;
  }
  return true;
}

export const principalCanViewEvery = (auth: AuthResult) => (pageIds: string[]): Promise<boolean> =>
  canViewEvery(pageIds, viewableByPrincipal(auth), (pageId) => canPrincipalViewPage(auth, pageId));
