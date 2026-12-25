"use client";

import React, { useEffect, useCallback, useRef, useState, useId } from 'react';
import dynamic from 'next/dynamic';
import { CanvasFrame } from '@/imago/retained/components/canvas/CanvasFrame';
import { ErrorBoundary } from '@/imago/retained/components/ai/shared';
import { useCanvasPreviewRevision } from '@pagespace/lib/canvas/use-canvas-preview-revision';
import { Dialog, DialogContent, DialogTitle } from '@/imago/retained/components/ui/dialog';
import { useDocument } from '@/imago/retained/hooks/useDocument';
import DocumentConflictGate from '@/imago/retained/components/layout/middle-content/page-views/document/DocumentConflictGate';
import { useDocumentManagerStore } from '@/stores/useDocumentManagerStore';
import { useEditingStore } from '@/stores/useEditingStore';
import { useSocket } from '@/imago/retained/hooks/useSocket';
import { useFindStore } from '@/stores/useFindStore';
import { usePublishStatusStore } from '@/stores/usePublishStatusStore';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { CanvasSettingsPanel } from './settings/CanvasSettingsPanel';
import { useCanvasTab } from './useCanvasTab';
import { CanvasFormTargetFooter, CanvasPreviewHeader } from './CanvasPreviewChrome';

function readEditor(pageId: string) {
  const { getDocument, conflicts, savingDocuments } = useDocumentManagerStore.getState();
  const document = getDocument(pageId);
  return {
    revision: document?.contentRevision,
    canAdopt: !!document && !document.isDirty && !conflicts.has(pageId) && !savingDocuments.has(pageId),
  };
}

interface CanvasPageViewProps {
  pageId: string;
  driveId: string;
  /** Gives the page if it was fetched just now for this opening, else null; it is then fetched here. */
  takeFreshPage?: () => unknown;
}

const MonacoEditor = dynamic(() => import('@/imago/retained/components/editors/MonacoEditor'), { ssr: false });

const CanvasPageView = ({ pageId, driveId, takeFreshPage }: CanvasPageViewProps) => {
  // The tab itself is chosen in the page strip (ui/files/page-types/canvas-page.tsx); this
  // view only renders the body for it.
  const { activeTab, isReadOnly } = useCanvasTab(pageId);
  const themeBridgeEnabled = usePublishStatusStore((s) => s.statuses.get(pageId)?.settings.themeBridgeEnabled ?? true);

  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const closePreview = useCallback(() => setIsPreviewOpen(false), []);
  const containerRef = useRef<HTMLDivElement>(null);
  const hasInitializedRef = useRef(false);
  const isDirtyRef = useRef(false);
  const socket = useSocket();
  // Distinguishes this mount from any other simultaneous mount of the SAME
  // page (main center panel vs. an agent-session pane) — see DocumentView's
  // identical fix for why the key must not be pageId alone.
  const instanceId = useId();

  // Populates usePublishStatusStore for the header's PublishControls and the
  // Settings tab's Appearance category. The PREVIEW no longer reads
  // themeBridgeEnabled from here — the preview route reads published_pages
  // itself when it renders, so the frame and the published artifact resolve the
  // setting from one place and cannot drift.
  const fetchPublishStatus = usePublishStatusStore((s) => s.fetchStatus);
  useEffect(() => {
    fetchPublishStatus(pageId);
  }, [pageId, fetchPublishStatus]);

  const {
    document: documentState,
    isLoading,
    initializeAndActivate,
    updateContent,
    updateContentFromServer,
    saveWithDebounce,
    forceSave,
    conflict,
    resolveConflict,
    isResolvingConflict,
  } = useDocument(pageId);

  const previewKey = useCanvasPreviewRevision({
    pageId,
    driveId,
    previewOpen: activeTab === 'view' || isPreviewOpen,
    editorRevision: documentState?.contentRevision,
    readEditor,
    adoptContent: updateContentFromServer,
    fetchSnapshot: fetchWithAuth,
    socket,
  });

  const content = documentState?.content ?? '';

  // Find in page (view tab only; code tab uses Monaco's built-in find)
  const findQuery = useFindStore((s) => s.query);
  const isFindOpen = useFindStore((s) => s.isOpen);
  const reportMatches = useFindStore((s) => s.reportMatches);

  useEffect(() => {
    if (!isFindOpen || !findQuery || activeTab !== 'view') {
      reportMatches(0);
      return;
    }
    const parser = new DOMParser();
    const doc = parser.parseFromString(content, 'text/html');
    const text = (doc.body.textContent ?? '').toLowerCase();
    const q = findQuery.toLowerCase();
    let count = 0;
    let idx = text.indexOf(q);
    while (idx !== -1) {
      count++;
      idx = text.indexOf(q, idx + 1);
    }
    reportMatches(count);
  }, [isFindOpen, findQuery, content, activeTab, reportMatches]);

  // Store forceSave in ref to prevent cleanup effects from re-running
  const forceSaveRef = useRef(forceSave);
  useEffect(() => {
    forceSaveRef.current = forceSave;
  }, [forceSave]);

  // Flush a pending Code edit when switching to View. A successful save
  // advances the committed revision through the document store.
  useEffect(() => {
    if (activeTab === 'view') forceSaveRef.current().catch(console.error);
  }, [activeTab]);

  // Initialize document when component mounts (from the page just fetched, else from the API)
  useEffect(() => {
    if (!hasInitializedRef.current) {
      hasInitializedRef.current = true;
      initializeAndActivate({ fresh: takeFreshPage?.() });
    }
  }, [pageId, initializeAndActivate, takeFreshPage]);

  // Reset initialization flag when pageId changes
  useEffect(() => {
    hasInitializedRef.current = false;
  }, [pageId]);

  // Register editing state to prevent SWR revalidation during edits
  useEffect(() => {
    const componentId = `canvas-${pageId}-${instanceId}`;

    if (documentState?.isDirty) {
      useEditingStore.getState().startEditing(componentId, 'document', {
        pageId,
        componentName: 'CanvasPageView',
      });
    } else {
      useEditingStore.getState().endEditing(componentId);
    }

    return () => {
      useEditingStore.getState().endEditing(componentId);
    };
  }, [documentState?.isDirty, pageId, instanceId]);

  // Track isDirty in ref
  useEffect(() => {
    isDirtyRef.current = documentState?.isDirty || false;
  }, [documentState?.isDirty]);

  // Handle content changes from Monaco editor
  const handleContentChange = useCallback((newContent: string | undefined) => {
    if (isReadOnly) return;
    const value = newContent || '';
    updateContent(value);
    saveWithDebounce(value);
  }, [isReadOnly, updateContent, saveWithDebounce]);

  // Generic content read/write for the Forms settings category, which owns
  // all the <form> tag detection/wiring/deletion logic itself
  // (parse-form-tags.ts, @pagespace/lib/forms/form-html + embed-html) —
  // CanvasPageView just needs to persist whatever it decides the new content
  // should be.
  const handleFormsTabContentChange = useCallback((value: string) => {
    if (isReadOnly) return;
    updateContent(value);
    saveWithDebounce(value);
  }, [isReadOnly, updateContent, saveWithDebounce]);

  // Cleanup on unmount - auto-save any unsaved changes
  useEffect(() => {
    return () => {
      if (isDirtyRef.current) {
        forceSaveRef.current().catch(console.error);
      }
    };
  }, []);

  return (
    <div ref={containerRef} className="h-full flex flex-col relative">
      <DocumentConflictGate
        conflict={conflict}
        onResolve={resolveConflict}
        isResolving={isResolvingConflict}
        previewMode="plain"
      />
      {activeTab === 'code' && (
        <div className="flex-1 min-h-0">
          <MonacoEditor
            value={content}
            onChange={handleContentChange}
            language="html"
            readOnly={isReadOnly}
          />
        </div>
      )}
      {activeTab === 'view' && (
        <div className="flex min-h-0 flex-1 flex-col bg-background text-foreground">
          <CanvasPreviewHeader themeBridgeEnabled={themeBridgeEnabled} onFullscreen={() => setIsPreviewOpen(true)} />
          <div className="relative min-h-0 flex-1">
            {!isPreviewOpen && (
              <ErrorBoundary>
                <CanvasFrame pageId={pageId} previewKey={previewKey} />
              </ErrorBoundary>
            )}
          </div>
          <CanvasFormTargetFooter pageId={pageId} />
        </div>
      )}
      {activeTab === 'settings' && (
        <div className="flex-1 min-h-0 overflow-y-auto">
          <CanvasSettingsPanel
            pageId={pageId}
            content={content}
            onContentChange={handleFormsTabContentChange}
          />
        </div>
      )}

      <Dialog open={isPreviewOpen} onOpenChange={setIsPreviewOpen}>
        <DialogContent
          showCloseButton
          // Fills the visible screen (above an on-screen keyboard), its Close below the status bar.
          closeClassName="top-[calc(env(safe-area-inset-top)+1rem)]"
          className="w-screen h-[var(--visual-viewport-height,100dvh)] max-w-none max-h-none p-0 pt-[env(safe-area-inset-top)] gap-0 rounded-none border-0 sm:max-w-none"
        >
          <DialogTitle className="sr-only">Canvas preview</DialogTitle>
          <ErrorBoundary>
            <CanvasFrame pageId={pageId} previewKey={previewKey} title="Canvas preview" onEscape={closePreview} />
          </ErrorBoundary>
        </DialogContent>
      </Dialog>

      {isLoading && (
        <div className="absolute inset-0 bg-background/80 backdrop-blur-sm flex items-center justify-center">
          <div className="flex items-center gap-2">
            <div className="w-4 h-4 border-2 border-primary border-t-transparent rounded-full animate-spin" />
            <span className="text-sm text-muted-foreground">Loading canvas...</span>
          </div>
        </div>
      )}
    </div>
  );
};

export default React.memo(CanvasPageView);
