import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { Editor } from '@tiptap/react';

/** The control a click asked to edit from, until the editor it opened takes the focus or gives it up. */
export type FocusFrom = RefObject<HTMLElement | null>;

const viewOf = (editor: Editor | null) => {
  if (editor === null || editor.isDestroyed) return null;
  try {
    return editor.view;
  } catch {
    // TipTap's view throws until it is mounted.
    return null;
  }
};

/** Nothing holds the focus: what held it left the page. */
const focusIsFree = () => document.activeElement === null || document.activeElement === document.body;

/**
 * The only two times the editor takes the focus by itself:
 * - It replaces an editor that had it (read-only gives way to editable once the permission
 *   arrives): the focus and the selection carry over, unless another field has the focus by then.
 * - The viewer clicked `focusFrom` to edit: once the text can be edited, unless they have moved on
 *   from that control.
 *
 * Give the returned callback to the editor's `onDestroy`: it runs while the old view still exists.
 */
export function useEditorFocus(
  editor: Editor | null,
  { viewMounted, readOnly, focusFrom }: { readonly viewMounted: boolean; readonly readOnly: boolean; readonly focusFrom?: FocusFrom },
): (outgoing: Editor | null) => void {
  const held = useRef<{ readonly from: number; readonly to: number } | null>(null);

  useEffect(() => {
    const view = viewOf(editor);
    if (editor === null || view === null || !view.dom.isConnected) return;
    const selection = held.current;
    held.current = null;
    if (readOnly) return;
    const opener = focusFrom?.current ?? null;
    if (focusFrom) focusFrom.current = null;
    if (selection !== null && focusIsFree()) {
      editor.commands.setTextSelection(selection);
      view.focus();
    } else if (opener !== null && (document.activeElement === opener || (!opener.isConnected && focusIsFree()))) {
      view.focus();
    }
  }, [editor, viewMounted, readOnly, focusFrom]);

  return useCallback((outgoing) => {
    const view = viewOf(outgoing);
    if (outgoing === null || view === null) return;
    const { from, to } = outgoing.state.selection;
    held.current = view.hasFocus() ? { from, to } : null;
  }, []);
}
