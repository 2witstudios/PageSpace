'use client';

import { SaveStatusIndicator } from '@/components/layout/middle-content/content-header/SaveStatusIndicator';
import { DownloadButton } from '@/components/shared/DownloadButton';
import { useDocumentManagerStore } from '@/stores/useDocumentManagerStore';
import type { TreePage } from '@/hooks/usePageTree';
import { usePageContentSocket } from '@/hooks/usePageContentSocket';
import { useTakeFreshPage } from '../page-object/page-object';

/** What every page-type module receives from the page view. */
export type PageTypeProps = { readonly page: TreePage; readonly driveId: string; readonly pageId: string };

/**
 * useTakeFreshPage for a view whose code loads on its own. The view cannot hear of a change until
 * it is there: a change meanwhile uses up the answer, so the view asks again.
 */
export const useFreshPageForView = (pageId: string, driveId: string): (() => unknown) => {
  const takeFreshPage = useTakeFreshPage();
  usePageContentSocket(pageId, driveId, { onContentUpdated: takeFreshPage });
  return takeFreshPage;
};

/** Classic's header save status for one page, read from the same document store. */
export function SaveStatus({ pageId }: { readonly pageId: string }) {
  const isDirty = useDocumentManagerStore((state) => state.documents.get(pageId)?.isDirty ?? false);
  const isSaving = useDocumentManagerStore((state) => state.savingDocuments.has(pageId));
  return <SaveStatusIndicator isDirty={isDirty} isSaving={isSaving} />;
}

/** A file's Download. */
export function DownloadFile({ page }: { readonly page: TreePage }) {
  return <DownloadButton fileId={page.id} variant="ghost" />;
}
