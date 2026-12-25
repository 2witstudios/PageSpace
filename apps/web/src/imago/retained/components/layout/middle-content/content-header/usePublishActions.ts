"use client";

import { useCallback, useState } from 'react';
import { toast } from 'sonner';
import { HELD_ASSETS_DESCRIPTION, HELD_ASSETS_MESSAGE, heldAssetCount } from '@pagespace/lib/content-safety/held-assets';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import {
  usePublishStatusStore,
  publishStatusFromResponse,
  type PublishSettingsSnapshot,
} from '@/stores/usePublishStatusStore';
import type { PublishDialogOverrides } from './PublishSettingsDialog';

/** PublishSettingsSnapshot plus a transient "picked an uploaded file"
 *  alternative to pasting a URL — resolved server-side, never persisted as
 *  its own field. */
export interface PublishOverrides extends PublishSettingsSnapshot {
  ogImageFileId?: string;
}

interface PublishStatusResponse {
  published: boolean;
  url?: string;
  available?: boolean;
  isStale?: boolean;
  title?: string | null;
  description?: string | null;
  ogImageUrl?: string | null;
  noindex?: boolean;
  themeBridgeEnabled?: boolean;
}

const readError = async (res: Response): Promise<string> => {
  try {
    const data = (await res.json()) as { error?: unknown };
    return typeof data.error === 'string' ? data.error : 'Request failed';
  } catch {
    return 'Request failed';
  }
};

/**
 * A page's publish status and the requests that change it, shared by the classic
 * PublishControls (header, panel, strip) and the page "…" menu. The status lives in the shared
 * publish-status store, so every surface showing this page reflects an action taken in another;
 * fetching it is the caller's call (on mount, or when a menu opens).
 */
export function usePublishActions(pageId: string) {
  const status = usePublishStatusStore((s) => s.statuses.get(pageId));
  const setStatus = usePublishStatusStore((s) => s.setStatus);
  const [isBusy, setIsBusy] = useState(false);

  // Publish (or re-publish) the page. `overrides`, when provided, carries the
  // author's SEO settings; omitting it preserves whatever is persisted.
  const publish = useCallback(async (isUpdate = false, overrides?: PublishOverrides) => {
    setIsBusy(true);
    try {
      const body = overrides
        ? JSON.stringify({
            title: overrides.title,
            description: overrides.description,
            ogImageUrl: overrides.ogImageUrl,
            ogImageFileId: overrides.ogImageFileId,
            noindex: overrides.noindex,
            themeBridgeEnabled: overrides.themeBridgeEnabled,
          })
        : undefined;
      const res = await fetchWithAuth(`/api/pages/${pageId}/publish`, {
        method: 'POST',
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body } : {}),
      });
      if (!res.ok) {
        toast.error(await readError(res));
        return false;
      }
      const data = (await res.json()) as PublishStatusResponse & { url: string; isPrivate?: boolean };
      setStatus(pageId, {
        published: true,
        // Reaching this line required a successful POST, which is itself
        // edit-gated server-side — this viewer can edit.
        canEdit: true,
        url: data.url,
        available: true,
        isStale: false,
        hasLoadError: false,
        // Always read settings back from the server response, even when no
        // `overrides` were passed: it's not just "whatever was persisted
        // before" — an unpublish (DELETE) removes the published_pages row
        // entirely, so a bare republish after one gets fresh server
        // defaults, not the pre-unpublish settings. Caching the latter here
        // would show (and let Save silently restore) values the server has
        // already reset. This also covers the `overrides.ogImageFileId`
        // case: the request's `ogImageUrl` is a blank placeholder that the
        // server resolves to the real CDN URL, returned here.
        settings: publishStatusFromResponse(data).settings,
      });
      const said = isUpdate ? 'Page updated' : 'Page published';
      if (data.isPrivate === true) toast.success(said, { description: 'This page is private here, but anyone can open the published copy.' });
      else toast.success(said);
      if (heldAssetCount(data) > 0) toast.warning(HELD_ASSETS_MESSAGE, { description: HELD_ASSETS_DESCRIPTION });
      return true;
    } catch {
      toast.error('Failed to publish page');
      return false;
    } finally {
      setIsBusy(false);
    }
  }, [pageId, setStatus]);

  const unpublish = useCallback(async () => {
    setIsBusy(true);
    try {
      const res = await fetchWithAuth(`/api/pages/${pageId}/publish`, { method: 'DELETE' });
      if (!res.ok) {
        toast.error(await readError(res));
        return;
      }
      const prev = usePublishStatusStore.getState().statuses.get(pageId);
      if (prev) setStatus(pageId, { ...prev, published: false, url: null, isStale: false });
      toast.success('Page unpublished');
    } catch {
      toast.error('Failed to unpublish page');
    } finally {
      setIsBusy(false);
    }
  }, [pageId, setStatus]);

  const copyLink = useCallback(async () => {
    if (!status?.url) return;
    try {
      await navigator.clipboard.writeText(status.url);
      toast.success('Link copied');
    } catch {
      toast.error('Failed to copy link');
    }
  }, [status?.url]);

  /** Publish settings' Save: republish with the dialog's fields, keeping the page's theme bridge. */
  const saveSettings = useCallback(async (next: PublishDialogOverrides): Promise<boolean> => {
    const themeBridgeEnabled = usePublishStatusStore.getState().statuses.get(pageId)?.settings.themeBridgeEnabled ?? true;
    return publish(true, { ...next, themeBridgeEnabled });
  }, [pageId, publish]);

  return { status, isBusy, publish, unpublish, copyLink, saveSettings };
}
