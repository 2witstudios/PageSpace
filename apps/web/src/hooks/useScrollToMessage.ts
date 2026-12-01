'use client';

import { useEffect } from 'react';

/** How long a deep-linked message is outlined after it is scrolled into view. */
const HIGHLIGHT_MS = 2500;
/** How long to wait for the message to render (history load, conversation switch). */
const WAIT_MS = 15000;
const HIGHLIGHT_CLASS = 'find-highlight-current';
/** How often to ask a virtualized chat to bring the message into the DOM while waiting. */
const REVEAL_INTERVAL_MS = 500;

/** Window event a chat answers by scrolling a virtualized list to `detail.messageId` (ChatMessagesArea). */
export const REVEAL_MESSAGE_EVENT = 'pagespace:reveal-message';

/** An attribute-selector-safe id: CSS.escape where the runtime has it, else quote/backslash escaping. */
const escapeForSelector = (value: string): string =>
  typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(value) : value.replace(/["\\]/g, '\\$&');

/**
 * Scroll the chat message `messageId` into view and outline it briefly (SLP-2.1: opening an
 * agent-message notification lands on the message, not just the conversation). The message may
 * not be in the DOM yet — the conversation is still loading or switching — so this watches the
 * document until it appears, for up to WAIT_MS. Every chat renderer marks its rows with
 * `data-message-id`, so this works for the agent page, its panes and the global assistant alike.
 * `onDone` runs once the message was found (or the wait gave up).
 */
export function useScrollToMessage(messageId: string | null, onDone?: () => void): void {
  useEffect(() => {
    if (!messageId || typeof document === 'undefined') return;
    const selector = `[data-message-id="${escapeForSelector(messageId)}"]`;
    let observer: MutationObserver | null = null;
    const timers: ReturnType<typeof setTimeout>[] = [];

    let revealPoll: ReturnType<typeof setInterval> | null = null;
    const finish = () => {
      observer?.disconnect();
      observer = null;
      if (revealPoll) clearInterval(revealPoll);
      revealPoll = null;
      onDone?.();
    };

    const reveal = (): boolean => {
      const element = document.querySelector<HTMLElement>(selector);
      if (!element) return false;
      element.scrollIntoView({ block: 'center' });
      // A chat that is still settling (auto-scroll to bottom on load) can pull the view away
      // once; reveal again after it has.
      timers.push(setTimeout(() => element.scrollIntoView({ block: 'center' }), 400));
      element.classList.add(HIGHLIGHT_CLASS);
      timers.push(setTimeout(() => element.classList.remove(HIGHLIGHT_CLASS), HIGHLIGHT_MS));
      return true;
    };

    if (reveal()) {
      finish();
    } else {
      observer = new MutationObserver(() => {
        if (reveal()) finish();
      });
      observer.observe(document.body, { childList: true, subtree: true });
      // An older message in a virtualized list has no DOM row until the list scrolls to it.
      const askChat = () => window.dispatchEvent(new CustomEvent(REVEAL_MESSAGE_EVENT, { detail: { messageId } }));
      askChat();
      revealPoll = setInterval(askChat, REVEAL_INTERVAL_MS);
      timers.push(setTimeout(finish, WAIT_MS));
    }

    return () => {
      observer?.disconnect();
      if (revealPoll) clearInterval(revealPoll);
      // Keep the highlight-removal timers: the outline must not stick if the link is consumed.
    };
  }, [messageId, onDone]);
}
