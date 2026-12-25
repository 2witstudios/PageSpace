'use client';

import { createContext, useContext, useEffect, useState } from 'react';

/** The longest a chat waits for a page: one that fails, is slow or has no text never says it is showing. */
export const PAGE_FIRST_MS = 3000;

/** Holds a chat's first messages back until the page in front of it is showing. */
export type ChatTurn = {
  /** Resolves when the messages may load, PAGE_FIRST_MS after the first call at the latest. */
  readonly wait: () => Promise<void>;
  /** Lets them load now, and from now on. */
  readonly take: () => void;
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
