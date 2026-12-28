'use client';

import dynamic from 'next/dynamic';
import { formatDistance } from 'date-fns';
import { EditableTitle } from '@/components/layout/middle-content/content-header/EditableTitle';
import { EditorToggles } from '@/components/layout/middle-content/content-header/EditorToggles';
import Toolbar from '@/components/editors/Toolbar';
import type { DocumentToolbarState } from '@/components/layout/middle-content/page-views/document/DocumentView';
import { ToolbarStrip } from '@/imago/ui/frame/toolbar-strip/toolbar-strip';
import { PhoneToolbarDock } from '@/imago/ui/frame/phone/phone-toolbar-dock';
import { usePageTextShown } from '@/imago/ui/chat/chat-after-page';
import { usePage } from '../page-object/page-object';
import { FindStrip, useFindShortcut } from './find-in-page';
import { SaveStatus, useFreshPageForView, type PageTypeProps } from './shared';

const DocumentView = dynamic(() => import('@/components/layout/middle-content/page-views/document/DocumentView'), { ssr: false });

/** The document's updatedAt from the page the route fetched, or null while it is unknown. */
export const editedAtOf = (data: unknown): Date | null => {
  if (typeof data !== 'object' || data === null || !('updatedAt' in data)) return null;
  const { updatedAt } = data;
  if (typeof updatedAt !== 'string' && !(updatedAt instanceof Date)) return null;
  const date = new Date(updatedAt);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** Why a meeting transcript has no AI summary, or null: only a transcript whose summary was skipped has one. */
export const summarySkippedOf = (data: unknown): string | null =>
  typeof data === 'object' && data !== null && 'summarySkipped' in data && typeof data.summarySkipped === 'string'
    ? data.summarySkipped
    : null;

/** The board's muted meta line: "Edited 2 minutes ago". The "by <name>" part waits on needs-api. */
export const editedLabel = (updatedAt: Date, now: Date = new Date()): string =>
  `Edited ${formatDistance(updatedAt, now, { addSuffix: true })}`;

/**
 * The Formatting strip (C-Files-Doc): the optional Rich/Code mode group, the formatting tools while the
 * rich editor is on screen, and Saving… / Saved at the end.
 */
export function FormattingStrip({ pageId, state }: { readonly pageId: string; readonly state: DocumentToolbarState }) {
  return (
    <ToolbarStrip label="Formatting">
      <EditorToggles />
      {state.formatting ? <Toolbar editor={state.editor} contentMode={state.contentMode} /> : <div className="flex-1" />}
      <SaveStatus pageId={pageId} />
    </ToolbarStrip>
  );
}

/** The in-body title (34–40px) with the meta line above it and any skipped-summary line below, inside the document's scroll area. */
export function DocumentTitle({ pageId }: { readonly pageId: string }) {
  const { data } = usePage(pageId);
  const updatedAt = editedAtOf(data);
  const summarySkipped = summarySkippedOf(data);
  return (
    <div className="pt-8">
      {updatedAt ? <p className="mb-2 text-xs text-ink-muted">{editedLabel(updatedAt)}</p> : null}
      <EditableTitle pageId={pageId} variant="body" />
      {summarySkipped ? <p className="mt-2 text-sm text-ink-muted">{summarySkipped}</p> : null}
    </div>
  );
}

/**
 * A document in the v3 middle (C-Files-Doc): the Formatting strip, the in-body title, then the editor.
 * On a phone the strip takes no row under the head: it docks over the keyboard while editing.
 */
export function DocumentPage({ page, driveId, pageId }: PageTypeProps) {
  useFindShortcut(pageId);
  const takeFreshPage = useFreshPageForView(pageId, driveId);
  const onTextShown = usePageTextShown();
  return (
    <div className="flex h-full min-h-0 flex-col">
      <DocumentView
        pageId={pageId}
        driveId={driveId}
        takeFreshPage={takeFreshPage}
        onTextShown={onTextShown}
        renderToolbar={(state) => (
          <>
            <PhoneToolbarDock idle={<SaveStatus pageId={page.id} />}>
              <FormattingStrip pageId={page.id} state={state} />
            </PhoneToolbarDock>
            <FindStrip />
          </>
        )}
        bodyHeader={<DocumentTitle pageId={pageId} />}
      />
    </div>
  );
}
