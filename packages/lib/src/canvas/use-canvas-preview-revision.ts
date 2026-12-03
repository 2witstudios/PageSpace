'use client';

import { useEffect, useRef, useState } from 'react';
import { newestCanvasRevision, planCanvasSnapshot, type CanvasEditorBaseline, type CanvasSnapshot } from './preview-sync';

const RECONCILE_INTERVAL_MS = 10_000;
const SNAPSHOT_TIMEOUT_MS = 8_000;

type CanvasSocket = {
  connected: boolean;
  emit(event: 'join_drive', driveId: string): unknown;
  on(event: 'page:content-updated', listener: (event: { pageId: string }) => void): unknown;
  on(event: 'connect', listener: () => void): unknown;
  off(event: 'page:content-updated', listener: (event: { pageId: string }) => void): unknown;
  off(event: 'connect', listener: () => void): unknown;
};

type PreviewOptions = {
  pageId: string;
  driveId: string;
  previewOpen: boolean;
  editorRevision?: number;
  readEditor: (pageId: string) => CanvasEditorBaseline;
  adoptContent: (content: string, revision: number, mode?: CanvasSnapshot['contentMode']) => void;
  fetchSnapshot: (url: string, options: RequestInit) => Promise<Response>;
  socket: CanvasSocket | null;
};

export function useCanvasPreviewRevision({
  pageId, driveId, previewOpen, editorRevision, readEditor, adoptContent, fetchSnapshot, socket,
}: PreviewOptions): number | undefined {
  const [observed, setObserved] = useState<{ pageId: string; revision: number }>();
  const observedRef = useRef(observed);

  useEffect(() => {
    if (!socket) return;
    const join = () => { socket.emit('join_drive', driveId); };
    if (socket.connected) join();
    socket.on('connect', join);
    // The drive room can be shared by the tree and other panes on this socket.
    return () => { socket.off('connect', join); };
  }, [driveId, socket]);

  useEffect(() => {
    let stopped = false;
    let pending: AbortController | undefined;
    let queued = false;
    const getObserved = () => observedRef.current?.pageId === pageId ? observedRef.current.revision : undefined;

    const reconcile = async () => {
      if (stopped) return;
      if (pending) {
        queued = true;
        return;
      }

      const controller = new AbortController();
      pending = controller;
      const timeout = window.setTimeout(() => controller.abort(), SNAPSHOT_TIMEOUT_MS);
      try {
        const editor = readEditor(pageId);
        const after = editor.canAdopt ? editor.revision : newestCanvasRevision(getObserved(), editor.revision);
        const url = `/api/canvas/${encodeURIComponent(pageId)}/content?after=${after ?? -1}`;
        const response = await fetchSnapshot(url, { cache: 'no-store', signal: controller.signal });
        if (!response.ok) return;
        const snapshot: CanvasSnapshot = await response.json();
        if (controller.signal.aborted || !Number.isSafeInteger(snapshot.contentRevision) || snapshot.contentRevision < 0) return;

        // A request can finish after a save or a keystroke. Read the editor
        // baseline again before making either decision.
        const previous = getObserved();
        const { revision, adopt } = planCanvasSnapshot(snapshot, previous, readEditor(pageId));
        if (revision !== previous) {
          const next = { pageId, revision };
          observedRef.current = next;
          setObserved(next);
        }
        if (adopt && snapshot.content !== undefined) {
          adoptContent(snapshot.content, snapshot.contentRevision, snapshot.contentMode);
        }
      } catch {
        // The last good preview stays mounted. The next event or poll retries.
      } finally {
        window.clearTimeout(timeout);
        pending = undefined;
        if (queued) {
          queued = false;
          void reconcile();
        }
      }
    };

    const onPageUpdate = (event: { pageId: string }) => {
      if (event.pageId === pageId) void reconcile();
    };
    const onConnect = () => { void reconcile(); };
    const reconcileVisiblePreview = () => {
      if (previewOpen && document.visibilityState === 'visible') void reconcile();
    };

    socket?.on('page:content-updated', onPageUpdate);
    socket?.on('connect', onConnect);
    const interval = previewOpen ? window.setInterval(reconcileVisiblePreview, RECONCILE_INTERVAL_MS) : undefined;
    if (previewOpen) document.addEventListener('visibilitychange', reconcileVisiblePreview);
    reconcileVisiblePreview();

    return () => {
      stopped = true;
      pending?.abort();
      socket?.off('page:content-updated', onPageUpdate);
      socket?.off('connect', onConnect);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', reconcileVisiblePreview);
    };
  }, [adoptContent, fetchSnapshot, pageId, previewOpen, readEditor, socket]);

  return newestCanvasRevision(editorRevision, observed?.pageId === pageId ? observed.revision : undefined);
}
