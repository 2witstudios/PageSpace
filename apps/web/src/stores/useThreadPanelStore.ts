/**
 * Thread Panel Store
 *
 * Tracks the open/closed state of the right-side ThreadPanel that overlays
 * channel and DM message lists. The panel is generic across both surfaces;
 * `source` + `contextId` discriminate which channel/DM the open thread
 * belongs to so the mounting page can render the panel only when the
 * context still matches the route.
 *
 * Stores are pure: navigation cleanup (close-on-context-change) is performed
 * by the mounting page via `useEffect`, not from inside the store.
 *
 * It also holds the text of replies being edited, because the panel is built
 * again when the thread moves between the phone's sheet and the side column.
 */

import { create } from 'zustand';
import { onPagePersonChange } from '@/lib/auth/session-end';

export type ThreadPanelSource = 'channel' | 'dm';

export interface OpenThreadArgs {
  source: ThreadPanelSource;
  contextId: string;
  parentId: string;
}

const replyEditKey = (personId: string, replyId: string): string => `${personId}\n${replyId}`;

export interface ThreadPanelState {
  open: boolean;
  source: ThreadPanelSource | null;
  contextId: string | null;
  parentId: string | null;
  openThread: (args: OpenThreadArgs) => void;
  close: () => void;
  /** Unsaved text of replies being edited, per person and reply. In this page's memory only. */
  replyEdits: Readonly<Record<string, string>>;
  /** Keeps the text, or with null ends the edit. */
  setReplyEdit: (personId: string, replyId: string, text: string | null) => void;
}

/** The text of the person's edit of that reply; undefined when they are not editing it. */
export const replyEditOf = (
  { replyEdits }: Pick<ThreadPanelState, 'replyEdits'>,
  personId: string | null,
  replyId: string,
): string | undefined => (personId ? replyEdits[replyEditKey(personId, replyId)] : undefined);

export const useThreadPanelStore = create<ThreadPanelState>((set) => ({
  open: false,
  source: null,
  contextId: null,
  parentId: null,
  openThread: ({ source, contextId, parentId }) =>
    set({ open: true, source, contextId, parentId }),
  close: () => set({ open: false, source: null, contextId: null, parentId: null }),
  replyEdits: {},
  setReplyEdit: (personId, replyId, text) =>
    set((state) => {
      const key = replyEditKey(personId, replyId);
      if (text !== null) return { replyEdits: { ...state.replyEdits, [key]: text } };
      if (!(key in state.replyEdits)) return state;
      const { [key]: _ended, ...replyEdits } = state.replyEdits;
      return { replyEdits };
    }),
}));

onPagePersonChange(() => useThreadPanelStore.setState({ replyEdits: {} }));
