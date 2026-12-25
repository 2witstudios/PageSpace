'use client';

import { useCallback, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { useSWRConfig } from 'swr';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';
import { PageHistory } from '@/imago/retained-adapters/page-history';
import { PublishSettingsDialog, dialogSettingsOf } from '@/imago/retained/components/layout/middle-content/content-header/PublishSettingsDialog';
import { usePublishActions } from '@/imago/retained/components/layout/middle-content/content-header/usePublishActions';
import {
  contentModeOf,
  useContentModeConversion,
  type ContentMode,
} from '@/imago/retained/components/layout/middle-content/content-header/useContentModeConversion';
import { usePublishStatusStore } from '@/stores/usePublishStatusStore';
import { isPublishablePageType } from '@pagespace/lib/content/page-types.config';
import { PageType } from '@pagespace/lib/utils/enums';
import { pageKey, usePage } from '../page-object/page-object';
import { menuPageOf } from '../page-actions/page-actions';
import { driveIdOf } from '../page-head/page-head-model';
import { publishMenuStateOf, type PublishMenuState } from '../page-actions/page-actions-model';

/** What a page tool item in the "…" menu asks for. */
export type PageToolAction =
  | { readonly kind: 'history' }
  | { readonly kind: 'publish' }
  | { readonly kind: 'publish-changes' }
  | { readonly kind: 'publish-settings' }
  | { readonly kind: 'copy-link' }
  | { readonly kind: 'unpublish' }
  | { readonly kind: 'format'; readonly mode: ContentMode };

/** The page's tools as the head's "…" menu sees them: plain state and callbacks. */
export type PageToolsMenu = {
  /** Publish as the menu offers it; null while the status loads, or where there is none. */
  readonly publish: PublishMenuState | null;
  /** A publish request is out. */
  readonly publishing: boolean;
  /** The document's format; the Format submenu's checked choice. */
  readonly contentMode: ContentMode;
  /** A conversion is out. */
  readonly converting: boolean;
  /** Void action: the menu opened; loads the page's publish status. */
  readonly onOpen: () => void;
  /** Void action: runs a tool. Opening the sheet or a dialog belongs after the menu has closed. */
  readonly run: (action: PageToolAction) => void;
};

/** Converts the document; null until the converter has mounted. */
type Convert = (nextMode: ContentMode, currentMode: ContentMode) => Promise<void>;

/**
 * The document's format conversion, rendered beside the sheet and dialog and drawing nothing. It
 * owns useDocument, which re-renders with every keystroke in the document; kept here, only this
 * child re-renders, not the page head. It hands `convert` up through a ref and reports a
 * conversion starting and ending.
 */
function ContentModeConverter({
  pageId,
  refresh,
  convertRef,
  onConverting,
}: {
  readonly pageId: string;
  readonly refresh: () => Promise<unknown>;
  readonly convertRef: MutableRefObject<Convert | null>;
  readonly onConverting: (converting: boolean) => void;
}) {
  const { isConverting, convert } = useContentModeConversion(pageId, refresh);
  useEffect(() => {
    convertRef.current = convert;
  }, [convert, convertRef]);
  useEffect(
    () => () => {
      convertRef.current = null;
    },
    [convertRef],
  );
  useEffect(() => onConverting(isConverting), [isConverting, onConverting]);
  return null;
}

export type PageTools = {
  readonly menu: PageToolsMenu;
  /** The Page history sheet and the Publish settings dialog, rendered outside the menu. */
  readonly element: ReactNode;
};

/**
 * The page head's tools behind its "…" menu, for the desktop head and the phone head alike:
 * Version history, Publish, Format and their sheet and dialog. They live here, not in the menu,
 * because the menu's content unmounts when it closes and these outlive it.
 */
export function usePageTools(pageId: string): PageTools {
  const { mutate } = useSWRConfig();
  const body = usePage(pageId).data;
  const page = menuPageOf(body);
  const driveId = driveIdOf(body);
  const publishable = page !== null && page.type !== 'CANVAS' && isPublishablePageType(PageType[page.type]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const fetchStatus = usePublishStatusStore((state) => state.fetchStatus);
  const { status, isBusy, publish, unpublish, copyLink, saveSettings } = usePublishActions(pageId);
  const refresh = useCallback(() => mutate(pageKey(pageId)), [mutate, pageId]);
  const convertRef = useRef<Convert | null>(null);
  const [converting, setConverting] = useState(false);
  const contentMode = contentModeOf(body);

  const run = (action: PageToolAction) => {
    switch (action.kind) {
      case 'history':
        setHistoryOpen(true);
        return;
      case 'publish':
        void publish();
        return;
      case 'publish-changes':
        void publish(true);
        return;
      case 'publish-settings':
        setSettingsOpen(true);
        return;
      case 'copy-link':
        void copyLink();
        return;
      case 'unpublish':
        void unpublish();
        return;
      case 'format':
        void convertRef.current?.(action.mode, contentMode);
        return;
    }
  };

  const menu: PageToolsMenu = {
    publish: page === null ? null : publishMenuStateOf(page.type, publishable, status, page.isPrivate),
    publishing: isBusy,
    contentMode,
    converting,
    onOpen: () => {
      if (publishable) void fetchStatus(pageId);
    },
    run,
  };

  const element =
    page === null ? null : (
      <RetainedSurface fill={false}>
        <PageHistory pageId={pageId} pageTitle={page.title} open={historyOpen} onOpenChange={setHistoryOpen} />
        {page.type === 'DOCUMENT' ? (
          <ContentModeConverter pageId={pageId} refresh={refresh} convertRef={convertRef} onConverting={setConverting} />
        ) : null}
        {status === undefined ? null : (
          <PublishSettingsDialog
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            initial={dialogSettingsOf(status)}
            driveId={driveId ?? undefined}
            isBusy={isBusy}
            onSave={async (next) => {
              if (await saveSettings(next)) setSettingsOpen(false);
            }}
          />
        )}
      </RetainedSurface>
    );

  return { menu, element };
}
