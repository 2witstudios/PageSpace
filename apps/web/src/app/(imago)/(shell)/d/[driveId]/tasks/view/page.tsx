import { redirect } from '@/imago/routing/redirect';
import { getViewer } from '@/imago/lib/auth/get-viewer';
import { keepSignInMarker } from '@/imago/lib/auth/sign-in-marker';

/** /tasks/view names no smart view: the Tasks pane alone, rather than a task list page called "view". */
export default async function Page({ params, searchParams }: {
  readonly params: Promise<{ readonly driveId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<never> {
  const [{ driveId }, query] = await Promise.all([params, searchParams, getViewer()]);
  redirect(keepSignInMarker(`/${encodeURIComponent(driveId)}/tasks`, query));
}
