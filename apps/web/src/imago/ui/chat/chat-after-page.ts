'use client';

import { createContext, startTransition, useContext, useEffect, useState } from 'react';

/** The longest a chat or a list waits for the page in front of it: one that fails, is slow or has no text never says it is showing. */
export const PAGE_FIRST_MS = 3000;

/** Holds a chat's first messages back until the page in front of it is showing. */
export type ChatTurn = {
  /** Resolves when the messages may load, PAGE_FIRST_MS after the first call at the latest. */
  readonly wait: () => Promise<void>;
  /** Lets them load now, and from now on. */
  readonly take: () => void;
  /** Resolves with `take` or the time limit. Asking for it starts no time limit. */
  readonly taken: Promise<void>;
};

export const createChatTurn = (): ChatTurn => {
  let take = (): void => {};
  const taken = new Promise<void>((resolve) => { take = resolve; });
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    wait: () => {
      timer ??= setTimeout(take, PAGE_FIRST_MS);
      return taken;
    },
    take: () => {
      if (timer !== null) clearTimeout(timer);
      take();
    },
    taken,
  };
};

const ChatTurnContext = createContext<ChatTurn | null>(null);

/** Goes around the shell's own chat only: a chat that is itself the open page never waits. */
export const ChatTurnProvider = ChatTurnContext.Provider;

/** The turn this chat's first messages wait for; null when they load at once. */
export const useChatTurn = (): ChatTurn | null => useContext(ChatTurnContext);

const PageTextShownContext = createContext<(() => void) | undefined>(undefined);

/** Goes around the open page, whose view says when its text is on screen. */
export const PageTextShownProvider = PageTextShownContext.Provider;

export const usePageTextShown = (): (() => void) | undefined => useContext(PageTextShownContext);

type FirstScreen = {
  /** Whether the viewer's own tier is known yet. */
  readonly hydrated: boolean;
  /** A page fills the screen and the chat is behind it: only ever so on a phone. */
  readonly pageInFront: boolean;
  /** The chat is on screen, over a page or alone. */
  readonly chatShown: boolean;
};

/**
 * The turn for a phone that opened on a page. It is settled once, on the first screen: anywhere
 * else, and for every screen opened later, there is none.
 */
export const useChatAfterPage = ({ hydrated, pageInFront, chatShown }: FirstScreen): ChatTurn | null => {
  const [turn, setTurn] = useState<ChatTurn | null | undefined>(undefined);
  if (turn === undefined && hydrated) setTurn(pageInFront ? createChatTurn() : null);
  useEffect(() => { if (chatShown) turn?.take(); }, [chatShown, turn]);
  return turn ?? null;
};

type ListBehind = {
  /** The chat's turn on the same screen: it is taken when the page's text shows. */
  readonly turn: ChatTurn | null;
  /** A page fills the screen and the list is behind it: only ever so on a phone. */
  readonly pageInFront: boolean;
};

/**
 * Whether the list behind the page may be drawn. On a phone that opened on a page it is not, from
 * the server's first draw on, until the page's text shows, PAGE_FIRST_MS pass or the page is no
 * longer in front. That last one counts in the same render, so an opened list is never missing.
 * Once drawn it stays.
 */
export const useListAfterPage = ({ turn, pageInFront }: ListBehind): boolean => {
  const [drawn, setDrawn] = useState(!pageInFront);
  if (!drawn && !pageInFront) setDrawn(true);
  useEffect(() => {
    if (drawn) return;
    let waiting = true;
    // Nobody sees it yet, so drawing it gives way to whatever the person does.
    const draw = () => { if (waiting) startTransition(() => setDrawn(true)); };
    const limit = setTimeout(draw, PAGE_FIRST_MS);
    void turn?.taken.then(draw);
    return () => { waiting = false; clearTimeout(limit); };
  }, [drawn, turn]);
  return drawn || !pageInFront;
};
