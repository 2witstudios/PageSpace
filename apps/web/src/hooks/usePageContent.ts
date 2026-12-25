import { useState, useEffect, useRef, useCallback } from 'react';
import { createId } from '@paralleldrive/cuid2';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { toast } from 'sonner';
import { useWriterGuard } from '@/lib/auth/writer';
import { SOMEONE_ELSE_SIGNED_IN } from '@/lib/documents/conflict-resolution';
import { isWrittenOver, keepText, keptTextBefore, peekKeptText, takeKeptText } from '@/lib/documents/kept-text';
import { offerKeptText } from '@/lib/documents/offer-kept-text';
import { useEditingStore } from '@/stores/useEditingStore';

export interface UsePageContentOptions {
  pageId: string | null;
  enabled?: boolean;
  debounceMs?: number;
  // When provided, seeds content without fetching. Use when the caller already
  // has the page content (e.g. from TreePage) and wants to avoid a redundant GET.
  initialContent?: string | null;
}

export const isRichContentEmpty = (html: string | null): boolean => {
  if (!html) return true;
  return (new DOMParser().parseFromString(html, 'text/html').body.textContent ?? '').trim().length === 0;
};

/** How long one save may hold refreshes back. It can outlive its editor, and a request that never settles has no owner to end it. */
const SAVE_HOLDS_REFRESHES_MS = 60_000;

/** Holds refreshes back while a save is out. This decides only when others refresh: whether the text is stored is up to the request. */
const holdRefreshesForSave = (pageId: string): (() => void) => {
  const id = `page-save-${createId()}`;
  const release = () => {
    clearTimeout(limit);
    useEditingStore.getState().endEditing(id);
  };
  const limit = setTimeout(release, SAVE_HOLDS_REFRESHES_MS);
  useEditingStore.getState().startEditing(id, 'document', { pageId });
  return release;
};

export const isDirty = (pending: string | null): boolean => pending !== null;

export const usePageContent = ({
  pageId,
  enabled = true,
  debounceMs = 1000,
  initialContent,
}: UsePageContentOptions) => {
  // If initialContent is provided, seed state from it and skip the first fetch.
  const seededRef = useRef(initialContent !== undefined);
  const [content, setContent] = useState<string | null>(
    initialContent !== undefined ? initialContent : null
  );
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  const pendingContentRef = useRef<string | null>(null);
  /** Whether what is pending still goes out as the person who wrote it. */
  const mayWriteRef = useRef<() => boolean>(() => true);
  /** What the page holds as far as this editor knows: loaded, or saved by it. */
  const storedRef = useRef<{ pageId: string | null; content: string | null }>({ pageId, content: initialContent ?? null });
  const writerGuard = useWriterGuard();
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const performSave = useCallback(
    async (contentToSave: string) => {
      if (!pageId) return;
      if (!mayWriteRef.current()) {
        toast.error(SOMEONE_ELSE_SIGNED_IN, { id: `not-saved-${pageId}` });
        return;
      }
      const dropKeptText = keptTextBefore(pageId);
      setIsSaving(true);
      const releaseRefreshes = holdRefreshesForSave(pageId);
      try {
        const response = await fetchWithAuth(`/api/pages/${pageId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: contentToSave }),
        });
        if (response.ok) {
          if (storedRef.current.pageId === pageId) storedRef.current = { pageId, content: contentToSave };
          dropKeptText(contentToSave);
        }
        // Only clear pending if no newer content arrived while this save was in-flight.
        if (pendingContentRef.current === contentToSave) {
          pendingContentRef.current = null;
        }
      } catch {
        // silent — next edit will retry
      } finally {
        setIsSaving(false);
        releaseRefreshes();
      }
    },
    [pageId]
  );

  useEffect(() => {
    if (!pageId || !enabled) return;

    // Skip the initial fetch when caller seeded content; fetch on subsequent
    // pageId changes as normal (seededRef flips to false after first skip).
    // Text kept from before is compared with what the page holds now, so that is read.
    const isSeeded = seededRef.current;
    seededRef.current = false;
    if (isSeeded && !peekKeptText(pageId)) return;

    let cancelled = false;
    // Clear stale content from previous page before the new fetch resolves.
    setContent(null);
    setIsLoading(true);

    fetchWithAuth(`/api/pages/${pageId}`)
      .then(res => (res.ok ? res.json() : null))
      .then(page => {
        if (cancelled) return;
        const stored: string | null = page?.content ?? null;
        storedRef.current = { pageId, content: stored };
        const kept = page ? peekKeptText(pageId) : null;
        if (!kept || !isWrittenOver(kept, stored)) {
          setContent(stored);
          if (kept) offerKeptText(pageId, kept);
          return;
        }
        // Closed before with text it could not save, and nothing was saved there since: that is shown, and saved.
        takeKeptText(pageId);
        pendingContentRef.current = kept.text;
        mayWriteRef.current = kept.mayWrite;
        setContent(kept.text);
        saveTimeoutRef.current = setTimeout(() => {
          const pending = pendingContentRef.current;
          if (pending !== null) performSave(pending).catch(() => {});
        }, debounceMs);
      })
      .catch(() => {
        if (!cancelled) setContent(null);
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [pageId, enabled, debounceMs, performSave]);

  // Force-save pending content on unmount, and when the editor closes but stays mounted.
  useEffect(() => {
    if (!enabled) return;
    return () => {
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
      const pending = pendingContentRef.current;
      pendingContentRef.current = null;
      if (pending !== null && pageId) {
        if (!mayWriteRef.current()) {
          keepText(pageId, { text: pending, mayWrite: mayWriteRef.current, base: storedRef.current.content });
          toast.error(SOMEONE_ELSE_SIGNED_IN, { id: `not-saved-${pageId}` });
          return;
        }
        const dropKeptText = keptTextBefore(pageId);
        const releaseRefreshes = holdRefreshesForSave(pageId);
        fetchWithAuth(`/api/pages/${pageId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: pending }),
        })
          .then((response) => {
            if (response.ok) dropKeptText(pending);
          })
          .catch(() => {})
          .finally(releaseRefreshes);
      }
    };
  }, [pageId, enabled]);

  const save = useCallback(
    (html: string) => {
      if (!pageId) return;
      pendingContentRef.current = html;
      mayWriteRef.current = writerGuard();
      setContent(html);

      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = setTimeout(() => {
        const pending = pendingContentRef.current;
        if (pending !== null) performSave(pending).catch(() => {});
      }, debounceMs);
    },
    [pageId, debounceMs, performSave, writerGuard]
  );

  const forceSave = useCallback(async () => {
    if (!isDirty(pendingContentRef.current) || !pageId) return;
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    const pending = pendingContentRef.current;
    if (pending !== null) await performSave(pending);
  }, [pageId, performSave]);

  return { content, isLoading, isSaving, save, forceSave };
};
