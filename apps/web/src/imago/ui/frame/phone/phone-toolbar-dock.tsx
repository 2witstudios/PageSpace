'use client';

import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { followKeyboardViewport, readKeyboardViewport } from '@/imago/lib/native/keyboard-viewport';
import { cn } from '../../cn';
import { usePhone } from '../viewport/use-viewport-tier';
import { isEditingTarget, isToolbarLayer, keyboardInset } from './phone-toolbar-dock-model';

/** The page body on a phone, which the shell marks `data-phone-doc-body`; the dock looks for the editor inside it. */
const PHONE_DOC_BODY = 'data-phone-doc-body';

/**
 * Idle, the toolbar takes no row under the head; while editing it is fixed to the bottom of the
 * visual viewport, over the keyboard, a raised strip casting its shadow up over the page. With no
 * keyboard up (a hardware keyboard) it clears the home indicator instead.
 */
export const phoneToolbarDockClass = (editing: boolean, keyboard: boolean): string =>
  editing ? cn('fixed right-0 bottom-0 left-0 z-popover bg-surface-raised shadow-dock', keyboard ? '' : 'phone-safe-bottom') : 'hidden';

/** What stays on screen while the strip is hidden (Saving… / Saved), over the top-right of the page. */
export const phoneToolbarIdleClass = 'pointer-events-none absolute top-1 right-3 z-rail text-xs';

/** A press on the toolbar keeps the editor focused, so the keyboard stays up; its fields still take focus. */
const keepEditorFocus = (event: MouseEvent<HTMLDivElement>): void => {
  if (event.target instanceof Element && event.target.closest('input, select, textarea') !== null) return;
  event.preventDefault();
};

/**
 * Tracks whether the page is being edited (focus in its editor, on the toolbar, or in a toolbar
 * menu) and how far the on-screen keyboard shrinks visualViewport from the bottom. In the iOS app it
 * never does: there the dock is lifted over the keyboard (keyboard-lift.ts).
 */
function useToolbarDock(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const [inset, setInset] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const dock = () => ref.current;
    const body = () => ref.current?.closest(`[${PHONE_DOC_BODY}]`) ?? null;
    const onFocusIn = (event: FocusEvent) =>
      setEditing((was) => isEditingTarget(event.target, body(), dock()) || (was && isToolbarLayer(event.target)));
    // Focus leaving for nowhere (a tap on the page, the keyboard's Done) ends the edit; focus
    // moving somewhere is settled by that element's focusin.
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget === null) setEditing(false);
    };
    setEditing(isEditingTarget(document.activeElement, body(), dock()));
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, [enabled]);

  // Measured before paint, so a new edit never shows the dock at the last edit's offset; it starts
  // from no keyboard again once the edit ends.
  useLayoutEffect(() => {
    if (!enabled || !editing) return;
    const measure = () => {
      const { layoutHeight, browserViewport } = readKeyboardViewport();
      setInset(keyboardInset(layoutHeight, browserViewport));
    };
    const unfollow = followKeyboardViewport(measure);
    measure();
    return () => {
      unfollow();
      setInset(0);
    };
  }, [enabled, editing]);

  // The page body gives up the space the docked strip covers, so the end of the document and the
  // caret on its last lines stay above the strip rather than under it. The keyboard needs no
  // padding: the phone frame already ends at it (useKeyboardFrame). Re-measured as the
  // keyboard moves, since the strip may wrap differently once it docks.
  useLayoutEffect(() => {
    const body = ref.current?.closest<HTMLElement>(`[${PHONE_DOC_BODY}]`);
    if (!enabled || !editing || body === null || body === undefined) return;
    body.style.paddingBottom = `${ref.current?.offsetHeight ?? 0}px`;
    return () => {
      body.style.paddingBottom = '';
    };
  }, [enabled, editing, inset]);

  return { ref, editing, inset };
}

export type PhoneToolbarDockProps = {
  readonly children: ReactNode;
  /** Shown on a phone while the strip is hidden: what the strip carries that must not vanish (its save state). */
  readonly idle?: ReactNode;
};

/**
 * Where a page type's editing toolbar mounts on a phone (C-Resp-Phone-Doc): hidden while the editor
 * is not focused (its `idle` part, the save state, stays up), docked directly over the on-screen
 * keyboard while it is, still scrolling sideways (the page body's phone-doc-body utility). Above a
 * phone it is the toolbar as it was.
 */
export function PhoneToolbarDock({ children, idle = null }: PhoneToolbarDockProps): ReactNode {
  const phone = usePhone();
  const { ref, editing, inset } = useToolbarDock(phone);
  if (!phone) return children;
  return (
    <>
      {editing || idle === null ? null : (
        <div className={phoneToolbarIdleClass} data-phone-toolbar-idle="">
          {idle}
        </div>
      )}
      <div
        ref={ref}
        className={phoneToolbarDockClass(editing, inset > 0)}
        style={editing && inset > 0 ? { bottom: inset } : undefined}
        data-phone-toolbar={editing ? 'editing' : 'idle'}
        onMouseDown={keepEditorFocus}
      >
        {children}
      </div>
    </>
  );
}
