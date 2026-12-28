'use client';

import { useEffect, useId, useRef, useCallback, useState } from 'react';
import dynamic from 'next/dynamic';
import { type Editor } from '@tiptap/react';
import type { FocusFrom } from '@/components/editors/use-editor-focus';
import { useDocument } from '@/hooks/useDocument';
import DocumentConflictGate from '@/components/layout/middle-content/page-views/document/DocumentConflictGate';
import { useDocumentManagerStore } from '@/stores/useDocumentManagerStore';
import { useEditingStore } from '@/stores/useEditingStore';
import { Button } from '@/components/ui/button';
import { resolveDescriptionSeed, type DescriptionPage } from '@/components/layout/middle-content/page-views/task-list/description-seed';

const RichEditor = dynamic(() => import('@/components/editors/RichEditor'), { ssr: false });

interface TaskListDescriptionContentProps {
  pageId: string;
  canEdit: boolean;
  /** The page as it was read. One object, so its content and revision come from the same read. */
  page: DescriptionPage;
  className?: string;
  onEditorChange?: (editor: Editor | null) => void;
  focusFrom?: FocusFrom;
}

export function TaskListDescriptionContent({
  pageId,
  canEdit,
  page,
  className,
  onEditorChange,
  focusFrom,
}: TaskListDescriptionContentProps) {
  const {
    document: docState,
    updateContent,
    saveWithDebounce,
    forceSave,
    initializeAndActivate,
    conflict,
    resolveConflict,
    isResolvingConflict,
  } = useDocument(pageId);
  // Two panes can show one list; with a shared key, the first to unmount would end the other's session.
  const instanceId = useId();
  // Text with no known revision cannot be checked against someone else's edit, so it may not be edited.
  const isReady = docState?.contentRevision !== undefined;

  // Set when the fetch failed with nothing cached. Nothing is stored in that case, so the next attempt
  // fetches again instead of finding an empty description cached as if it were real.
  // Keyed by page: the component survives a pageId change, and a late result for the page it left must not
  // clear or set the failure shown for the current one.
  const [failedPageId, setFailedPageId] = useState<string | null>(null);
  const loadFailed = failedPageId === pageId;
  const loadDescription = useCallback(async () => {
    setFailedPageId((failed) => (failed === pageId ? null : failed));
    const loaded = await initializeAndActivate({ emptyOnFailure: false });
    setFailedPageId((failed) => (loaded ? (failed === pageId ? null : failed) : pageId));
  }, [initializeAndActivate, pageId]);

  // Seed the store from the caller's page when it has content and its revision; otherwise fetch both.
  useEffect(() => {
    const seed = resolveDescriptionSeed({
      cached: useDocumentManagerStore.getState().documents.get(pageId),
      page,
    });
    if (seed.kind === 'seed') {
      useDocumentManagerStore.getState().upsertDocument(pageId, seed.content, seed.contentMode, seed.contentRevision);
    } else if (seed.kind === 'fetch') {
      void loadDescription();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId]);

  // Register with useEditingStore while dirty so SWR doesn't revalidate mid-edit.
  useEffect(() => {
    const componentId = `task-description-${pageId}-${instanceId}`;
    if (docState?.isDirty && canEdit) {
      useEditingStore.getState().startEditing(componentId, 'document', { pageId });
    } else {
      useEditingStore.getState().endEditing(componentId);
    }
    return () => { useEditingStore.getState().endEditing(componentId); };
  }, [docState?.isDirty, pageId, canEdit, instanceId]);

  // Keep a stable ref so the unmount cleanup always calls the latest forceSave.
  const forceSaveRef = useRef(forceSave);
  useEffect(() => { forceSaveRef.current = forceSave; }, [forceSave]);
  useEffect(() => {
    return () => { forceSaveRef.current().catch(() => {}); };
  }, []);

  const handleChange = useCallback((html: string) => {
    updateContent(html);
    saveWithDebounce(html);
  }, [updateContent, saveWithDebounce]);

  const content = docState?.content ?? page.content ?? '';

  if (loadFailed && !isReady) {
    return (
      <div className={className}>
        <div role="alert" className="flex items-center gap-3 text-sm text-muted-foreground">
          <span>The description could not be loaded.</span>
          <Button variant="outline" size="sm" onClick={() => void loadDescription()}>
            Retry
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className={className}>
      <DocumentConflictGate
        conflict={conflict}
        onResolve={resolveConflict}
        isResolving={isResolvingConflict}
      />
      <RichEditor
        value={content}
        onChange={handleChange}
        // Not ready means the content is still loading; edits to the placeholder would be lost.
        readOnly={!canEdit || !isReady}
        contentMode="html"
        onEditorChange={onEditorChange}
        focusFrom={focusFrom}
      />
    </div>
  );
}
