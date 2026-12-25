"use client";

import { useEffect, useRef, useState } from 'react';
import { useParams } from '@/imago/retained-adapters/navigation';
import { Settings2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { usePublishStatusStore } from '@/stores/usePublishStatusStore';
import { PublishSettingsDialog, dialogSettingsOf } from './PublishSettingsDialog';
import { usePublishActions } from './usePublishActions';
import { PRIVATE_PUBLISH_NOTE } from '@/imago/ui/files/page-actions/page-actions-model';

interface PublishControlsProps {
  pageId: string;
  /** Mirrors the page document's isDirty flag. When it transitions true→false
   *  (a save just completed) and the page is published, the control marks itself
   *  stale so the user sees the Update button without a page reload. */
  contentDirty?: boolean;
  /** 'header' (default): rendered among other populated header buttons, so
   *  staying silent when unavailable is fine. 'panel': rendered as the sole
   *  content of a dedicated tab/panel, where silence would leave a blank tab —
   *  render an explanatory message instead. 'strip': the page toolbar strip's
   *  publish status chip and primary update action (no settings dialog). */
  variant?: 'header' | 'panel' | 'strip';
  /** A private page says beside Publish that publishing makes it public. */
  isPrivate?: boolean;
}

const PublishControls = ({ pageId, contentDirty, variant = 'header', isPrivate = false }: PublishControlsProps) => {
  const params = useParams<{ driveId?: string }>();
  const driveId = params?.driveId;
  // Shared across every surface showing this page's publish state (this
  // header control, the canvas Settings tab's Publish/Appearance categories,
  // the page "…" menu) so an action taken in one is immediately reflected in
  // the others instead of each independently caching a stale snapshot from
  // its own mount-time fetch.
  const { status, isBusy, publish: handlePublish, unpublish: handleUnpublish, copyLink: handleCopy, saveSettings } = usePublishActions(pageId);
  const fetchStatus = usePublishStatusStore((s) => s.fetchStatus);
  const setStatus = usePublishStatusStore((s) => s.setStatus);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const prevDirtyRef = useRef<boolean | undefined>(undefined);

  useEffect(() => {
    fetchStatus(pageId);
  }, [pageId, fetchStatus]);

  // When a save completes (dirty → clean), mark the published version as stale
  // so the Update button appears without requiring a page reload.
  useEffect(() => {
    if (prevDirtyRef.current === true && contentDirty === false) {
      const current = usePublishStatusStore.getState().statuses.get(pageId);
      if (current?.published) setStatus(pageId, { ...current, isStale: true });
    }
    prevDirtyRef.current = contentDirty;
  }, [contentDirty, pageId, setStatus]);

  if (!status) {
    return <span className="px-4 py-2 text-sm text-muted-foreground">Loading…</span>;
  }

  // Publishing isn't configured on this deployment (e.g. no PUBLISH_BUCKET),
  // or this viewer can view but not edit — the GET route now serves
  // `published`/`available` to any viewer (see the route's view-permission
  // comment) so the View tab's preview stays accurate for everyone, but
  // that means this control must check `canEdit` itself rather than relying
  // on a 403 to hide it: without this, a view-only viewer on an unpublished
  // page would see an enabled Publish button that only reveals the
  // permission failure once its own POST 403s. (A genuine 403 — no view
  // access at all — still surfaces via `hasLoadError`'s transient-failure
  // case, handled separately.) In the header (among other populated
  // buttons) staying silent is fine; in a standalone panel (the canvas
  // Settings tab) silence would leave the tab blank, so explain instead.
  if (!status.available || !status.canEdit) {
    if (variant === 'panel') {
      return (
        <p className="text-sm text-muted-foreground">
          {status.hasLoadError
            ? "Couldn't load publishing status. Try again shortly."
            : "Publishing isn't available for this page."}
        </p>
      );
    }
    return null;
  }

  if (!status.published || !status.url) {
    return (
      <>
        {isPrivate && <span className="text-xs text-muted-foreground">{PRIVATE_PUBLISH_NOTE}</span>}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => handlePublish()}
          disabled={isBusy}
        >
          {isBusy ? 'Publishing…' : 'Publish'}
        </Button>
      </>
    );
  }

  const dialogSettings = dialogSettingsOf(status);

  // The page toolbar strip (canvas) shows a Published chip and Republish where the header shows a
  // Stale badge and Update; both carry the same URL, Settings, Copy link and Unpublish controls.
  const isStrip = variant === 'strip';

  return (
    <div
      className={
        isStrip
          ? 'flex flex-none items-center gap-2'
          : 'flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1 max-w-full'
      }
    >
      {isStrip && (
        <span className="whitespace-nowrap rounded-full bg-yellow-100 px-2 py-0.5 text-xs text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400">
          {status.isStale ? 'Published · changes not live' : 'Published'}
        </span>
      )}
      <a
        href={status.url}
        target="_blank"
        rel="noreferrer"
        className={
          isStrip
            ? 'min-w-0 max-w-[12rem] truncate text-sm text-blue-500 hover:underline'
            : 'min-w-0 max-w-[10rem] sm:max-w-[16rem] truncate text-sm text-blue-500 hover:underline'
        }
        title={status.url}
      >
        {status.url}
      </a>
      <div className="flex flex-wrap items-center gap-2">
        {status.isStale && isStrip && (
          <Button size="sm" onClick={() => handlePublish(true)} disabled={isBusy}>
            {isBusy ? 'Republishing…' : 'Republish'}
          </Button>
        )}
        {status.isStale && !isStrip && (
          <>
            <span className="px-2 py-0.5 text-xs rounded-full bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400 whitespace-nowrap">
              Stale
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => handlePublish(true)}
              disabled={isBusy}
            >
              {isBusy ? 'Updating…' : 'Update'}
            </Button>
          </>
        )}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setSettingsOpen(true)}
          aria-label="Publish settings"
        >
          <Settings2 className="h-4 w-4" />
          Settings
        </Button>
        <Button variant="ghost" size="sm" onClick={handleCopy}>
          Copy link
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="text-red-500 hover:text-red-500"
          onClick={handleUnpublish}
          disabled={isBusy}
        >
          {isBusy ? 'Unpublishing…' : 'Unpublish'}
        </Button>
      </div>

      <PublishSettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        initial={dialogSettings}
        driveId={driveId}
        isBusy={isBusy}
        onSave={async (next) => {
          if (await saveSettings(next)) setSettingsOpen(false);
        }}
      />
    </div>
  );
};

export default PublishControls;
