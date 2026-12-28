import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { useSocketReconnected } from '@/imago/realtime/realtime-provider';
import { fetchBackTo, mergeRange, sentAt, type HistoryPage } from '@/lib/messages/catch-up';
import { reconcileOptimistic } from '@/lib/messages/reconcile-optimistic';
import { isOnScreen, type UnsavedMarks } from '@/lib/messages/unsaved-change';

interface ChannelRow extends UnsavedMarks {
  id: string;
  createdAt: string | Date;
  clientNonce?: string;
}

type Change<T> = (messages: T[]) => T[];

interface ChannelMessagesOptions<T> {
  authorOf: (row: T) => string | null | undefined;
  looksLikeSameSend: (pending: T, confirmed: T) => boolean;
  /** The channel's messages are on screen for the first time since it was opened. */
  onOpened: () => void;
  /** Messages missed while the connection was down are on screen. */
  onMissedShown: () => void;
}

/** Waits between attempts when the server cannot answer. After the last one, the next reconnect asks. */
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];

/** The server answered and will say the same again: no access, no such channel. */
class Refused extends Error {}

type ChannelPage<T> = HistoryPage<T> & { lastReadAt: string | null };

async function fetchChannelPage<T>(pageId: string, cursor: string | null): Promise<ChannelPage<T>> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  const res = await fetchWithAuth(`/api/channels/${pageId}/messages${query}`);
  if (!res.ok) {
    const refused = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
    throw new (refused ? Refused : Error)(`Failed to load channel messages: ${res.status}`);
  }
  const data: Partial<ChannelPage<T>> = await res.json();
  return { messages: data.messages ?? [], nextCursor: data.nextCursor ?? null, lastReadAt: data.lastReadAt ?? null };
}

interface ChannelHistory<T> extends HistoryPage<T> {
  /** The channel these messages are in. */
  pageId: string;
  /** The viewer's read watermark as the channel opened. */
  lastReadAt: string | null;
}

const nothingYet = <T>(pageId: string): ChannelHistory<T> => ({ pageId, messages: [], nextCursor: null, lastReadAt: null });

/**
 * A channel's top-level messages: the latest page when it opens, older pages on request, and after
 * a lost connection whatever was missed. Mount it after the hook that joins the channel's room, so
 * a live message sent while the missed ones are being asked for is not lost.
 *
 * What it returns changes only the channel it was returned for. A request can outlast the channel's
 * time on screen, and its answer then finds no list to change.
 */
export function useChannelMessages<T extends ChannelRow>(pageId: string, options: ChannelMessagesOptions<T>) {
  const [stored, setStored] = useState(() => nothingYet<T>(pageId));
  // Another channel: its list starts empty, before anything of the last one is drawn under its name.
  const history = stored.pageId === pageId ? stored : nothingYet<T>(pageId);
  if (history !== stored) setStored(history);
  const setHistory = useCallback((change: (held: ChannelHistory<T>) => ChannelHistory<T>) => {
    setStored((held) => (held.pageId === pageId ? change(held) : held));
  }, [pageId]);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const latest = useRef(options);
  useEffect(() => { latest.current = options; });

  /** The channel the refs below are about. */
  const open = useRef(pageId);
  /**
   * The changes made to the list since a refresh went out. Its answer may predate them, so they are
   * made again on top of it; each one is safe to make twice. Null while no refresh is out. The array
   * also names the refresh: another one here means its answer is no longer wanted.
   */
  const changesSinceRefresh = useRef<Change<T>[] | null>(null);
  /** The viewer's own changes the server has not answered yet. */
  const unanswered = useRef(new Set<Change<T>>());
  /** This channel's first page is on screen, not the previous channel's messages. */
  const opened = useRef(false);
  /**
   * The list has no holes up to this time: the newest message loaded or received live. It does not
   * move while messages may be missing, so neither a live message nor the viewer's own send, stored
   * on the far side of the gap, passes for the end of it.
   */
  const completeUpTo = useRef<number | null>(null);
  const mayMissSome = useRef(false);
  /** Replaced when the list starts again, so an older page asked for before that is dropped. */
  const start = useRef({});

  const changeMessages = useCallback((change: Change<T>) => {
    if (open.current === pageId) changesSinceRefresh.current?.push(change);
    setHistory((held) => {
      const messages = change(held.messages);
      return messages === held.messages ? held : { ...held, messages };
    });
  }, [pageId, setHistory]);

  /** Makes a change now and holds it over any refresh until the server has answered `request`. */
  const changeWhile = useCallback(async (change: Change<T>, request: () => Promise<unknown>) => {
    unanswered.current.add(change);
    changeMessages(change);
    try {
      await request();
    } finally {
      unanswered.current.delete(change);
    }
  }, [changeMessages]);

  /** Shows a message just sent. Not repeated over a refresh, which keeps unfinished sends itself. */
  const addPending = useCallback((message: T) => {
    setHistory((held) => ({ ...held, messages: [...held.messages, message] }));
  }, [setHistory]);

  /** Shows a stored message, in place of the unfinished send it confirms. */
  const confirm = useCallback((message: T) => {
    const { authorOf, looksLikeSameSend } = latest.current;
    changeMessages((held) => reconcileOptimistic(held, message, authorOf, looksLikeSameSend));
  }, [changeMessages]);

  /** Shows a message that arrived over the channel's room. */
  const receive = useCallback((message: T) => {
    if (opened.current && !mayMissSome.current) {
      completeUpTo.current = Math.max(completeUpTo.current ?? 0, sentAt(message));
    }
    confirm(message);
  }, [confirm]);

  /** One attempt at the latest messages, back to what is already complete. */
  const attempt = useCallback(async () => {
    const since = [...unanswered.current];
    changesSinceRefresh.current = since;
    const wanted = () => changesSinceRefresh.current === since;
    let readAt: string | null = null;
    try {
      const range = await fetchBackTo<T>(async (cursor) => {
        const page = await fetchChannelPage<T>(pageId, cursor);
        if (cursor === null) readAt = page.lastReadAt;
        return page;
      }, completeUpTo.current, wanted);
      if (!wanted()) return;

      const { authorOf, looksLikeSameSend, onOpened, onMissedShown } = latest.current;
      const seenUpTo = completeUpTo.current;
      const newest = range.rows.at(-1);
      if (!range.joins) start.current = {};
      const opening = !opened.current;
      setHistory((held) => {
        const merged = mergeRange(held, range, authorOf, looksLikeSameSend);
        return {
          ...held,
          nextCursor: merged.nextCursor,
          messages: since.reduce((list, change) => change(list), merged.messages),
          lastReadAt: opening ? readAt : held.lastReadAt,
        };
      });
      completeUpTo.current = newest ? sentAt(newest) : seenUpTo;
      mayMissSome.current = false;
      if (opening) {
        opened.current = true;
        onOpened();
      } else if (newest && sentAt(newest) > (seenUpTo ?? 0)) {
        onMissedShown();
      }
    } finally {
      if (wanted()) changesSinceRefresh.current = null;
    }
  }, [pageId, setHistory]);

  // Retries belong to the refresh that started them; the next refresh, or leaving, ends them.
  const refreshing = useRef({});
  const refresh = useCallback(async () => {
    const mine = {};
    refreshing.current = mine;
    for (let tries = 0; refreshing.current === mine; tries += 1) {
      try {
        await attempt();
        return;
      } catch (error) {
        if (refreshing.current !== mine) return;
        if (error instanceof Refused || tries === RETRY_DELAYS_MS.length) {
          console.error('Failed to load channel messages:', error);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[tries]));
      }
    }
  }, [attempt]);

  useEffect(() => {
    open.current = pageId;
    opened.current = false;
    completeUpTo.current = null;
    mayMissSome.current = false;
    start.current = {};
    void refresh();
    return () => {
      changesSinceRefresh.current = null;
      refreshing.current = {};
    };
  }, [pageId, refresh]);

  // Whatever was sent, edited or deleted while the socket was down is never sent again: ask for it.
  // The room's own `connect` listener may be the later one (it is renewed when the channel changes),
  // so the question waits for this event's listeners to finish and goes out after the join. Realtime
  // enters the room only after its own access check and does not say when: a message stored after the
  // list is read and before that check ends is in neither, until the next reconnect or reopening.
  useSocketReconnected(() => {
    mayMissSome.current = true;
    queueMicrotask(() => void refresh());
  });

  const { nextCursor, lastReadAt } = history;
  const messages = useMemo(() => history.messages.filter(isOnScreen), [history.messages]);
  const loadOlder = useCallback(async () => {
    if (loadingOlder || nextCursor === null) return;
    setLoadingOlder(true);
    const from = start.current;
    try {
      const older = await fetchChannelPage<T>(pageId, nextCursor);
      if (start.current !== from) return;
      setHistory((held) => {
        const known = new Set(held.messages.map((row) => row.id));
        return {
          ...held,
          messages: [...older.messages.filter((row) => !known.has(row.id)), ...held.messages],
          nextCursor: older.nextCursor,
        };
      });
    } catch (error) {
      console.error('Failed to load older messages:', error);
    } finally {
      setLoadingOlder(false);
    }
  }, [pageId, loadingOlder, nextCursor, setHistory]);

  return { messages, lastReadAt, hasMore: nextCursor !== null, loadingOlder, loadOlder, changeMessages, changeWhile, addPending, confirm, receive };
}
