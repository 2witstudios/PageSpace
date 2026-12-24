'use client';

import { useEffect } from 'react';
import { FindBar } from '@/imago/retained/components/find/FindBar';
import { useFindStore } from '@/stores/useFindStore';
import { useFindKey } from '@/imago/ui/frame/hotkeys/use-find-key';
import { ToolbarStrip } from '@/imago/ui/frame/toolbar-strip/toolbar-strip';

const openFind = (): boolean => {
  const find = useFindStore.getState();
  if (find.isOpen) {
    const field = document.querySelector<HTMLInputElement>('[data-find-field]');
    field?.focus();
    field?.select();
  } else {
    find.open();
  }
  return true;
};

/**
 * ⌘F on a page whose view marks the matches itself (IMC-9.10): a document, a sheet, a channel. Opens
 * the find strip, or refocuses its field when it is already open. The find state is cleared when the
 * page changes or goes away. Not for a canvas: its view can only count matches, so the browser's own
 * find, which shows them, keeps the key there.
 */
export function useFindShortcut(pageId: string): void {
  useFindKey(openFind);
  useEffect(() => () => useFindStore.getState().reset(), [pageId]);
}

/** The find strip under the page's own strip (C-Files-Doc-Find); renders nothing while find is closed. */
export function FindStrip() {
  const isOpen = useFindStore((state) => state.isOpen);
  if (!isOpen) return null;
  return (
    <ToolbarStrip label="Find in page">
      <FindBar />
    </ToolbarStrip>
  );
}
