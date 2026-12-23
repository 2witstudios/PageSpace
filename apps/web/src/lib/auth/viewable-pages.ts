import { getPrincipalBatchPagePermissions, type AuthResult } from '@/lib/auth';

/** Which of `pageIds` the reader can open. A tool call has its own: `viewableByActor`. */
export type ReadViewablePages = (pageIds: string[]) => Promise<ReadonlySet<string>>;

export const viewableByPrincipal = (auth: AuthResult): ReadViewablePages => async (pageIds) => {
  const permissions = await getPrincipalBatchPagePermissions(auth, pageIds);
  return new Set(pageIds.filter((id) => permissions.get(id)?.canView));
};
