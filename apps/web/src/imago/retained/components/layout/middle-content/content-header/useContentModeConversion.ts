"use client";

import { useCallback, useState } from 'react';
import { toast } from 'sonner';
import { fetchWithAuth } from '@/imago/retained/lib/auth/auth-fetch';
import { useDocument } from '@/imago/retained/hooks/useDocument';
import { useDocumentManagerStore } from '@/imago/retained/stores/useDocumentManagerStore';

/** A document's storage format: Rich Text (html) or Markdown. */
export type ContentMode = 'html' | 'markdown';

export const isContentMode = (value: unknown): value is ContentMode => value === 'html' || value === 'markdown';

/** The page's mode as the page route reports it: anything but Markdown is Rich Text. */
export const contentModeOf = (page: unknown): ContentMode =>
  typeof page === 'object' && page !== null && (page as { contentMode?: unknown }).contentMode === 'markdown'
    ? 'markdown'
    : 'html';

/**
 * Converting a document between Rich Text and Markdown, shared by Page Setup and the page "…"
 * menu's Format submenu: confirm, save pending edits first (a parked conflict blocks that save),
 * convert on the server, load the converted content and refresh the page. `refresh` re-reads the
 * page wherever the caller cached it.
 */
export function useContentModeConversion(pageId: string, refresh: () => Promise<unknown>) {
  const [isConverting, setIsConverting] = useState(false);
  const { forceSave, updateContentFromServer } = useDocument(pageId);

  const convert = useCallback(async (nextMode: ContentMode, currentMode: ContentMode) => {
    if (nextMode === currentMode || isConverting) {
      return;
    }

    const confirmMessage = nextMode === 'markdown'
      ? 'Convert this page from Rich Text to Markdown?'
      : 'Convert this page from Markdown to Rich Text?';

    if (!window.confirm(confirmMessage)) {
      return;
    }

    setIsConverting(true);

    try {
      const doc = useDocumentManagerStore.getState().documents.get(pageId);
      if (doc?.isDirty) {
        if (doc.saveTimeout) {
          clearTimeout(doc.saveTimeout);
        }

        const saveResult = await forceSave();
        if (!saveResult) {
          // A parked save conflict blocks writes until the user picks a
          // version, so "save first" would be advice they cannot follow.
          const blockedByConflict = useDocumentManagerStore
            .getState()
            .conflicts.has(pageId);
          toast.error(
            blockedByConflict
              ? 'Resolve the editing conflict on this page before converting'
              : 'Please save your changes before converting'
          );
          return;
        }
      }

      // Typing while the preliminary save was out still belongs to the old
      // mode. Convert only once that newer buffer has also been saved.
      if (useDocumentManagerStore.getState().documents.get(pageId)?.isDirty) {
        toast.error('Please save your changes before converting');
        return;
      }

      const response = await fetchWithAuth(`/api/pages/${pageId}/convert-content-mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetMode: nextMode }),
      });

      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Conversion failed');
      }

      const result = await response.json();

      updateContentFromServer(result.content, result.contentRevision, result.contentMode);

      await refresh();
      toast.success(`Converted to ${nextMode === 'markdown' ? 'Markdown' : 'Rich Text'}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Conversion failed');
    } finally {
      setIsConverting(false);
    }
  }, [isConverting, refresh, pageId, forceSave, updateContentFromServer]);

  return { isConverting, convert };
}
