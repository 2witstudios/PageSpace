'use client';

import { createContext, useContext } from 'react';

/**
 * The reading column a chat's content sits in, inside a scroller that spans the whole pane.
 *
 * Imago's full-screen chat used to centre the chat host itself, which made the scroller the
 * centred column: its scrollbar sat mid-screen and the gutters beside it did not scroll. The host
 * now fills the pane, and each chat surface centres only its content (the messages, the welcome,
 * the composer) with this class. Empty (the default) wherever the chat already fits its pane, such
 * as the docked sidebar, so nothing there changes.
 */
const ChatColumnContext = createContext('');

export const ChatColumnProvider = ChatColumnContext.Provider;

export const useChatColumnClass = (): string => useContext(ChatColumnContext);
