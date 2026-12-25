import { toast } from 'sonner';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { usePublishStatusStore } from '@/stores/usePublishStatusStore';
import { namesOf, stillPublishedOf, type StillPublishedAction, type StillPublishedPage } from './still-published';

/** True once the page is off the web; a page that was no longer published counts. */
const unpublish = async (pageId: string): Promise<boolean> => {
  try {
    const response = await fetchWithAuth(`/api/pages/${encodeURIComponent(pageId)}/publish`, { method: 'DELETE' });
    if (!response.ok && response.status !== 404) return false;
  } catch {
    return false;
  }
  const { statuses, setStatus } = usePublishStatusStore.getState();
  const status = statuses.get(pageId);
  if (status) setStatus(pageId, { ...status, published: false, url: null, isStale: false });
  return true;
};

const unpublishAll = async (pages: readonly StillPublishedPage[]): Promise<void> => {
  const toastId = toast.loading(pages.length === 1 ? 'Unpublishing page...' : 'Unpublishing pages...');
  const failed: StillPublishedPage[] = [];
  // One at a time: each one rebuilds its site's sitemap.
  for (const page of pages) if (!(await unpublish(page.pageId))) failed.push(page);
  if (failed.length === 0) {
    toast.success(pages.length === 1 ? 'Page unpublished' : `${pages.length} pages unpublished`, { id: toastId });
    return;
  }
  toast.error(`Could not unpublish ${namesOf(failed)}.`, {
    id: toastId,
    description: failed.length === 1 ? 'It is still published.' : 'They are still published.',
    duration: Infinity,
    closeButton: true,
    action: { label: 'Try again', onClick: () => void unpublishAll(failed) },
  });
};

const headline = (pages: readonly StillPublishedPage[], action: StillPublishedAction): string => {
  const state = action === 'private' ? 'private' : 'in the trash';
  return pages.length === 1
    ? `${namesOf(pages)} is ${state}, but still published.`
    : `${pages.length} pages are ${state}, but still published.`;
};

const detail = (pages: readonly StillPublishedPage[], mine: number): string => {
  if (pages.length === 1) {
    return mine === 1
      ? 'It stays on the public site until you unpublish it.'
      : 'It stays on the public site. Someone who can edit it can unpublish it.';
  }
  const names = `${namesOf(pages)}.`;
  if (mine === pages.length) return `${names} They stay on the public site until you unpublish them.`;
  if (mine === 0) return `${names} They stay on the public site. Someone who can edit them can unpublish them.`;
  return `${names} You can unpublish ${mine} of them. Someone who can edit the others can unpublish those.`;
};

/**
 * Tells the person which pages an action left published, and offers to unpublish them. Takes the
 * action's answer as it came; says nothing when nothing is still published. The notice stays until
 * it is closed or used, and nothing is unpublished without a click.
 */
export function noticeStillPublished(body: unknown, action: StillPublishedAction): void {
  const pages = stillPublishedOf(body);
  if (pages.length === 0) return;
  const mine = pages.filter((page) => page.canUnpublish);
  toast.warning(headline(pages, action), {
    description: detail(pages, mine.length),
    duration: Infinity,
    closeButton: true,
    ...(mine.length > 0 && {
      action: {
        label: mine.length === 1 ? 'Unpublish' : `Unpublish ${mine.length} pages`,
        onClick: () => void unpublishAll(mine),
      },
    }),
  });
}
