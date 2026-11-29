import { useEffect, useRef } from 'react';

const MESSAGE = '[data-message-menu]';
const MOVES = new Set(['ArrowUp', 'ArrowDown', 'Home', 'End']);

/**
 * One tab stop for a whole thread (a roving tabindex): the most recently focused message, or else
 * the newest, has tabIndex 0 and every other message -1. ArrowUp and ArrowDown move between
 * messages, Home and End jump to the first and last; Shift+F10 and the Menu key still open the
 * focused message's menu (MessageActionsMenu).
 *
 * Kept on the DOM rather than in React state so both renderers' lists (plain and virtualized) share
 * it without plumbing: messages render tabIndex -1, and this picks the one that is 0. A list that
 * changes (a new message, rows the virtualizer mounts) is re-synced by a MutationObserver.
 */
export function useRovingMessageFocus<T extends HTMLElement>() {
  const ref = useRef<T>(null);

  useEffect(() => {
    const list = ref.current;
    if (!list) return;
    // The message the viewer last focused. Until there is one (or once it is gone), the tab stop is
    // the newest message, re-read on every sync so it follows the thread as replies arrive.
    let chosen: HTMLElement | null = null;
    const messages = () => [...list.querySelectorAll<HTMLElement>(MESSAGE)];
    const sync = () => {
      const all = messages();
      const active = chosen && list.contains(chosen) ? chosen : (all.at(-1) ?? null);
      for (const message of all) {
        const tabIndex = message === active ? 0 : -1;
        if (message.tabIndex !== tabIndex) message.tabIndex = tabIndex;
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLElement) || !event.target.matches(MESSAGE)) return;
      chosen = event.target;
      sync();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!MOVES.has(event.key) || !(event.target instanceof HTMLElement) || !event.target.matches(MESSAGE)) return;
      const all = messages();
      const at = all.indexOf(event.target);
      const next = { ArrowUp: all[at - 1], ArrowDown: all[at + 1], Home: all[0], End: all.at(-1) }[event.key];
      if (!next) return;
      event.preventDefault();
      next.focus();
    };
    const observer = new MutationObserver(sync);
    observer.observe(list, { childList: true, subtree: true });
    list.addEventListener('focusin', onFocusIn);
    list.addEventListener('keydown', onKeyDown);
    sync();
    return () => {
      observer.disconnect();
      list.removeEventListener('focusin', onFocusIn);
      list.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  return ref;
}
