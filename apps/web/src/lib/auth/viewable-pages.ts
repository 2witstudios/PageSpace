import { getPrincipalAccessiblePagesInDrive, getPrincipalBatchPagePermissions, type AuthResult } from '@/lib/auth';

/** Which of `pageIds` the reader can open. A tool call has its own: `viewableByActor`. */
export type ReadViewablePages = (pageIds: string[]) => Promise<ReadonlySet<string>>;

/**
 * A failed check reads as no page, which is safe where a page's content is at stake. With `throwOnError` it throws, for
 * a request whose answer would then be wrong rather than shorter.
 */
export const viewableByPrincipal = (auth: AuthResult, options?: { throwOnError?: boolean }): ReadViewablePages => async (pageIds) => {
  const permissions = options?.throwOnError
    ? await getPrincipalBatchPagePermissions(auth, pageIds, { throwOnError: true })
    : await getPrincipalBatchPagePermissions(auth, pageIds);
  return new Set(pageIds.filter((id) => permissions.get(id)?.canView));
};

/** Every page of `driveIds` the reader can open, for a search to name in its query: a LIMIT or count then sees no other page. */
export async function viewablePageIdsInDrives(auth: AuthResult, driveIds: readonly string[]): Promise<string[]> {
  const byDrive = await Promise.all(driveIds.map((driveId) => getPrincipalAccessiblePagesInDrive(auth, driveId)));
  return byDrive.flat().filter((page) => page.permissions.canView).map((page) => page.id);
}
