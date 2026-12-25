'use client';

import { useEffect, useRef } from 'react';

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
 * `onDone` runs once the message was found (or the wait gave up). Returns a stop.
 *
 * Tied to no component, for a link that leaves its own page to open the chat elsewhere.
 */
export function revealMessage(messageId: string, onDone?: () => void): () => void {
  const selector = `[data-message-id="${escapeForSelector(messageId)}"]`;
  const watches: (() => void)[] = [];

  // Leaves the highlight-removal timer: the outline must not stick if the link is consumed.
  const stop = () => watches.forEach((end) => end());
  const finish = () => {
    stop();
    onDone?.();
  };

  const reveal = (): boolean => {
    const element = document.querySelector<HTMLElement>(selector);
    if (!element) return false;
    element.scrollIntoView({ block: 'center' });
    // A chat that is still settling (auto-scroll to bottom on load) can pull the view away
    // once; reveal again after it has.
    setTimeout(() => element.scrollIntoView({ block: 'center' }), 400);
    element.classList.add(HIGHLIGHT_CLASS);
    setTimeout(() => element.classList.remove(HIGHLIGHT_CLASS), HIGHLIGHT_MS);
    return true;
  };

  if (reveal()) {
    finish();
    return stop;
  }
  const observer = new MutationObserver(() => {
    if (reveal()) finish();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  // An older message in a virtualized list has no DOM row until the list scrolls to it.
  const askChat = () => window.dispatchEvent(new CustomEvent(REVEAL_MESSAGE_EVENT, { detail: { messageId } }));
  askChat();
  const revealPoll = setInterval(askChat, REVEAL_INTERVAL_MS);
  const giveUp = setTimeout(finish, WAIT_MS);
  watches.push(() => observer.disconnect(), () => clearInterval(revealPoll), () => clearTimeout(giveUp));
  return stop;
}

/** `revealMessage` for as long as the component is there. */
export function useScrollToMessage(messageId: string | null, onDone?: () => void): void {
  useEffect(() => (messageId ? revealMessage(messageId, onDone) : undefined), [messageId, onDone]);
}

/** A virtualized list's answer to `revealMessage`: it scrolls to a message that has no row yet. */
export function useAnswerRevealMessage(
  messages: readonly { readonly id: string }[],
  isVirtualized: boolean,
  scrollToIndex: (index: number) => void,
): void {
  const scrollRef = useRef(scrollToIndex);
  scrollRef.current = scrollToIndex;
  useEffect(() => {
    if (!isVirtualized) return;
    const onReveal = (event: Event) => {
      const messageId = (event as CustomEvent<{ messageId?: string }>).detail?.messageId;
      const index = messageId ? messages.findIndex((m) => m.id === messageId) : -1;
      if (index >= 0) scrollRef.current(index);
    };
    window.addEventListener(REVEAL_MESSAGE_EVENT, onReveal);
    return () => window.removeEventListener(REVEAL_MESSAGE_EVENT, onReveal);
  }, [messages, isVirtualized]);
}
