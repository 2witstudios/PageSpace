'use client';

import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { cn } from '../../cn';
import { usePhone } from '../viewport/use-viewport-tier';
import { isEditingTarget, isToolbarLayer, keyboardInset } from './phone-toolbar-dock-model';

/** The page body on a phone, which the shell marks `data-phone-doc-body`; the dock looks for the editor inside it. */
const PHONE_DOC_BODY = 'data-phone-doc-body';

/**
 * Idle, the toolbar takes no row under the head; while editing it is fixed to the bottom of the
 * visual viewport, over the keyboard, on the page ground with a hairline over it. With no keyboard
 * up (a hardware keyboard) it clears the home indicator instead.
 */
export const phoneToolbarDockClass = (editing: boolean, keyboard: boolean): string =>
  editing ? cn('fixed right-0 bottom-0 left-0 z-popover border-t border-hairline bg-background', keyboard ? '' : 'phone-safe-bottom') : 'hidden';

/** A press on the toolbar keeps the editor focused, so the keyboard stays up; its fields still take focus. */
const keepEditorFocus = (event: MouseEvent<HTMLDivElement>): void => {
  if (event.target instanceof Element && event.target.closest('input, select, textarea') !== null) return;
  event.preventDefault();
};

/**
 * Tracks whether the page is being edited (focus in its editor, on the toolbar, or in a toolbar
 * menu) and how far the on-screen keyboard covers the bottom, from `visualViewport`.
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

  useEffect(() => {
    if (!enabled || !editing) return;
    const viewport = window.visualViewport ?? null;
    const measure = () => setInset(keyboardInset(document.documentElement.clientHeight, viewport));
    measure();
    viewport?.addEventListener('resize', measure);
    viewport?.addEventListener('scroll', measure);
    return () => {
      viewport?.removeEventListener('resize', measure);
      viewport?.removeEventListener('scroll', measure);
    };
  }, [enabled, editing]);

  return { ref, editing, inset };
}

/**
 * Where a page type's editing toolbar mounts on a phone (C-Resp-Phone-Doc): hidden while the editor
 * is not focused, docked directly over the on-screen keyboard while it is, still scrolling sideways
 * (the page body's phone-doc-body utility). Above a phone it is the toolbar as it was.
 */
export function PhoneToolbarDock({ children }: { readonly children: ReactNode }): ReactNode {
  const phone = usePhone();
  const { ref, editing, inset } = useToolbarDock(phone);
  if (!phone) return children;
  return (
    <div
      ref={ref}
      className={phoneToolbarDockClass(editing, inset > 0)}
      style={editing && inset > 0 ? { bottom: inset } : undefined}
      data-phone-toolbar={editing ? 'editing' : 'idle'}
      onMouseDown={keepEditorFocus}
    >
      {children}
    </div>
  );
}
