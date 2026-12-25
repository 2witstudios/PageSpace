import { toast } from 'sonner';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { usePublishStatusStore } from '@/stores/usePublishStatusStore';
import { namesOf, siteUncheckedIn, stillPublishedOf, unpublishedOf, type StillPublishedAction, type StillPublishedPage } from './still-published';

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
  const which = pages.length === 1 ? namesOf(pages) : `${pages.length} pages`;
  if (action === 'trash') return `${which} could not be taken off the public site.`;
  return `${which} ${pages.length === 1 ? 'is' : 'are'} private, but still published.`;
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

/** What an undo did there, from its answer: it may have moved some pages to the trash and made others private. */
export function noticeAfterUndo(body: unknown): void {
  const site = (body as { readonly publicSite?: { readonly trashed?: unknown; readonly madePrivate?: unknown } } | null | undefined)?.publicSite;
  noticeStillPublished(site?.trashed, 'trash');
  noticeStillPublished(site?.madePrivate, 'private');
}

/**
 * Tells the person what an action did on the public site, from the action's answer as it came.
 * Pages still published are named with an offer to unpublish them; that notice stays until it is
 * closed or used. Says nothing when nothing was published.
 */
export function noticeStillPublished(body: unknown, action: StillPublishedAction): void {
  if (action === 'trash' && unpublishedOf(body)) {
    toast.info('Taken off the public site.', { description: 'Restoring from the trash does not publish it again.' });
  }
  if (action === 'trash' && siteUncheckedIn(body)) {
    toast.warning('Could not check the public site.', {
      description: 'Something you moved to the trash may still be on it.',
      duration: Infinity,
      closeButton: true,
    });
  }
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
