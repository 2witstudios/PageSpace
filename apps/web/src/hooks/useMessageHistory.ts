import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { useSocketEvent, useSocketReconnected } from '@/imago/realtime/realtime-provider';
import { fetchBackTo, mergeRange, sentAt, type HistoryPage } from '@/lib/messages/catch-up';
import { putInPlace } from '@/lib/messages/put-in-place';
import { reconcileOptimistic } from '@/lib/messages/reconcile-optimistic';
import { isOnScreen, withoutMessage, type UnsavedMarks } from '@/lib/messages/unsaved-change';

interface MessageRow extends UnsavedMarks {
  id: string;
  createdAt: string | Date;
  clientNonce?: string;
}

/** Changes a list of messages. `whole` says that it reaches back to the first one. */
type Change<T> = (messages: T[], whole: boolean) => T[];

const applyAll = <T>(changes: readonly Change<T>[], messages: T[], whole: boolean): T[] =>
  changes.reduce((list, change) => change(list, whole), messages);

/** What the server answers a list with: a page of it, and whatever else that route says. */
type Answer<T> = Partial<HistoryPage<T>>;

interface MessageHistoryOptions<T, A> {
  authorOf: (row: T) => string | null | undefined;
  looksLikeSameSend: (pending: T, confirmed: T) => boolean;
  /** The messages are on screen for the first time since the list was opened. */
  onOpened?: () => void;
  /** Messages missed while the connection was down are on screen. */
  onMissedShown?: () => void;
  /** The server's answer for the latest page, each time it is shown, and when it was asked for (`performance.now()`). */
  onLatest?: (answer: A, askedAt: number) => void;
  /**
   * Asks again also when the viewer comes back to the window, for what no event tells (that a DM was read),
   * and on the tab's first connect, for what was sent between the load and that.
   */
  refreshOften?: boolean;
  /** Where one message of the list is read, for `restore`. */
  messageUrl?: (messageId: string) => string;
  /** For tests: reads a page in place of the server. */
  fetcher?: (url: string) => Promise<unknown>;
}

/** Waits between attempts when the server cannot answer. After the last one the next reconnect asks; a list with nothing on screen repeats it. */
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
/** Coming back to the window asks at most this often. */
const FOCUS_REFRESH_MS = 5000;

/** The server answered and will say the same again: no access, no such list. */
class Refused extends Error {
  constructor(readonly status: number) {
    super(`Failed to load messages: ${status}`);
  }
}

const readJson = async (url: string): Promise<unknown> => {
  const res = await fetchWithAuth(url);
  if (res.ok) return res.json();
  const refused = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
  throw refused ? new Refused(res.status) : new Error(`Failed to load messages: ${res.status}`);
};

const withCursor = (url: string, cursor: string | null): string =>
  cursor === null ? url : `${url}${url.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}`;

/** `run`, again after a wait while the server cannot answer and the answer is `wanted`. `onFailure` says whether to go on past the last wait. */
async function withRetries<R>(run: () => Promise<R>, wanted: () => boolean, onFailure: () => boolean = () => false): Promise<R> {
  for (let tries = 0; ; tries += 1) {
    try {
      return await run();
    } catch (error) {
      if (!wanted()) throw error;
      const endless = onFailure();
      if (error instanceof Refused || (tries >= RETRY_DELAYS_MS.length && !endless)) throw error;
      const wait = RETRY_DELAYS_MS[Math.min(tries, RETRY_DELAYS_MS.length - 1)];
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (!wanted()) throw error;
    }
  }
}

interface History<T, A> extends HistoryPage<T> {
  /** The list these messages are of. */
  listUrl: string | null;
  /** The answer the list opened with; null until it has. */
  opened: A | null;
  /** It has not opened, and the last attempt failed. */
  failed: boolean;
}

const nothingYet = <T, A>(listUrl: string | null): History<T, A> => ({ listUrl, messages: [], nextCursor: null, opened: null, failed: false });

/**
 * The messages of a channel, a DM or a thread: the latest page when it opens, older pages on request,
 * and after a lost connection whatever was missed. Mount it after the hook that joins the room, so a
 * live message sent while the missed ones are being asked for is not lost.
 *
 * What it returns changes only the list it was returned for. A request can outlast the list's time
 * on screen, and its answer then finds nothing to change.
 *
 * `listUrl` names the list, and is where its latest page is read; null while there is none.
 */
export function useMessageHistory<T extends MessageRow, A extends Answer<T> = Answer<T>>(listUrl: string | null, options: MessageHistoryOptions<T, A>) {
  const [stored, setStored] = useState(() => nothingYet<T, A>(listUrl));
  // Another list starts empty, before anything of the last one is drawn under its name.
  const history = stored.listUrl === listUrl ? stored : nothingYet<T, A>(listUrl);
  if (history !== stored) setStored(history);
  const setHistory = useCallback((change: (held: History<T, A>) => History<T, A>) => {
    setStored((held) => (held.listUrl === listUrl ? change(held) : held));
  }, [listUrl]);
  /** The list an older page is on its way for. */
  const [loadingOlderOf, setLoadingOlderOf] = useState<string | null>(null);

  const latest = useRef(options);
  useEffect(() => { latest.current = options; });

  /** The list the refs below are about. */
  const open = useRef(listUrl);
  /**
   * For each request that is out, the changes made to the list since it went. Its answer may predate
   * them, so they are made again on top of it; each one is safe to make twice.
   */
  const recorders = useRef(new Set<Change<T>[]>());
  /** What the refresh that is out has recorded. Another one here means its answer is no longer wanted. */
  const changesSinceRefresh = useRef<Change<T>[] | null>(null);
  /** The viewer's own changes the server has not answered yet. */
  const unanswered = useRef(new Set<Change<T>>());
  /** This list's first page is on screen, not the previous list's messages. */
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
  /** The newest `restore` of each message; an earlier one's answer is older than what it says. */
  const restoring = useRef(new Map<string, object>());

  const readPage = useCallback(async (cursor: string | null) => {
    const answer = ((await (latest.current.fetcher ?? readJson)(withCursor(listUrl ?? '', cursor))) ?? {}) as A;
    return { answer, messages: answer.messages ?? [], nextCursor: answer.nextCursor ?? null };
  }, [listUrl]);

  /** Starts recording for a request, with what the server may not have yet. */
  const record = useCallback((): Change<T>[] => {
    const since = [...unanswered.current];
    recorders.current.add(since);
    return since;
  }, []);

  const changeMessages = useCallback((change: Change<T>) => {
    if (open.current === listUrl) for (const since of recorders.current) since.push(change);
    setHistory((held) => {
      const messages = change(held.messages, held.nextCursor === null);
      return messages === held.messages ? held : { ...held, messages };
    });
  }, [listUrl, setHistory]);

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

  /** Shows a message that arrived over the room. */
  const receive = useCallback((message: T) => {
    if (opened.current && !mayMissSome.current) {
      completeUpTo.current = Math.max(completeUpTo.current ?? 0, sentAt(message));
    }
    confirm(message);
  }, [confirm]);

  /** One attempt at the latest messages, back to what is already complete. */
  const attempt = useCallback(async () => {
    const since = record();
    changesSinceRefresh.current = since;
    const askedAt = performance.now();
    const wanted = () => changesSinceRefresh.current === since;
    let answer: A | null = null;
    try {
      const range = await fetchBackTo<T>(async (cursor) => {
        const page = await readPage(cursor);
        if (cursor === null) answer = page.answer;
        return page;
      }, completeUpTo.current, wanted);
      if (!wanted()) return;

      const { authorOf, looksLikeSameSend, onOpened, onMissedShown, onLatest } = latest.current;
      const seenUpTo = completeUpTo.current;
      const newest = range.rows.at(-1);
      if (!range.joins) start.current = {};
      setHistory((held) => {
        const merged = mergeRange(held, range, authorOf, looksLikeSameSend);
        return {
          ...held,
          nextCursor: merged.nextCursor,
          messages: applyAll(since, merged.messages, merged.nextCursor === null),
          opened: held.opened ?? answer,
          failed: false,
        };
      });
      completeUpTo.current = newest ? sentAt(newest) : seenUpTo;
      mayMissSome.current = false;
      if (answer) onLatest?.(answer, askedAt);
      if (!opened.current) {
        opened.current = true;
        onOpened?.();
      } else if (newest && sentAt(newest) > (seenUpTo ?? 0)) {
        onMissedShown?.();
      }
    } finally {
      recorders.current.delete(since);
      if (wanted()) changesSinceRefresh.current = null;
    }
  }, [record, readPage, setHistory]);

  // Retries belong to the refresh that started them; the next refresh, or leaving, ends them.
  const refreshing = useRef({});
  const refresh = useCallback(async () => {
    const mine = {};
    refreshing.current = mine;
    const wanted = () => refreshing.current === mine;
    try {
      await withRetries(attempt, wanted, () => {
        setHistory((held) => (held.opened ? held : { ...held, failed: true }));
        return !opened.current;
      });
    } catch (error) {
      if (wanted()) console.error('Failed to load messages:', error);
    }
  }, [attempt, setHistory]);

  /** Asks again for a list that failed to open. */
  const retry = useCallback(() => {
    setHistory((held) => ({ ...held, failed: false }));
    void refresh();
  }, [refresh, setHistory]);

  useEffect(() => {
    open.current = listUrl;
    opened.current = false;
    completeUpTo.current = null;
    mayMissSome.current = false;
    start.current = {};
    if (listUrl !== null) void refresh();
    const [recording, asked] = [recorders.current, restoring.current];
    return () => {
      recording.clear();
      asked.clear();
      changesSinceRefresh.current = null;
      refreshing.current = {};
    };
  }, [listUrl, refresh]);

  // Whatever was sent, edited or deleted while the socket was down is never sent again: ask for it.
  // The room's own `connect` listener may be the later one (it is renewed when the room changes),
  // so the question waits for this event's listeners to finish and goes out after the join. Realtime
  // enters the room only after its own access check and does not say when: a message stored after the
  // list is read and before that check ends is in neither, until the next reconnect or reopening.
  const refreshOften = options.refreshOften ?? false;
  const catchUp = () => {
    if (listUrl === null) return;
    mayMissSome.current = true;
    queueMicrotask(() => void refresh());
  };
  useSocketReconnected(() => { if (!refreshOften) catchUp(); });
  useSocketEvent('connect', () => { if (refreshOften) catchUp(); });

  useEffect(() => {
    if (!refreshOften || listUrl === null) return;
    let asked = Date.now();
    const onBack = () => {
      if (changesSinceRefresh.current !== null || document.visibilityState !== 'visible' || Date.now() - asked < FOCUS_REFRESH_MS) return;
      asked = Date.now();
      void refresh();
    };
    // A list that has opened hears of the outage from the socket.
    const onOnline = () => { if (!opened.current) void refresh(); };
    window.addEventListener('focus', onBack);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onBack);
    return () => {
      window.removeEventListener('focus', onBack);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onBack);
    };
  }, [refreshOften, listUrl, refresh]);

  const { nextCursor } = history;
  const messages = useMemo(() => history.messages.filter(isOnScreen), [history.messages]);
  const loadingOlder = listUrl !== null && loadingOlderOf === listUrl;
  /** Loads the page before the first message on screen. `beforeShown` is called just before it is put there. */
  const loadOlder = useCallback(async (beforeShown?: () => void) => {
    if (loadingOlder || nextCursor === null) return;
    setLoadingOlderOf(listUrl);
    const from = start.current;
    const since = record();
    try {
      const older = await readPage(nextCursor);
      if (start.current !== from) return;
      beforeShown?.();
      setHistory((held) => {
        const known = new Set(held.messages.map((row) => row.id));
        // What is on screen already has the changes; only the page may predate them.
        const page = applyAll(since, older.messages, older.nextCursor === null).filter((row) => !known.has(row.id));
        return { ...held, messages: [...page, ...held.messages], nextCursor: older.nextCursor };
      });
    } catch (error) {
      console.error('Failed to load older messages:', error);
    } finally {
      recorders.current.delete(since);
      setLoadingOlderOf((of) => (of === listUrl ? null : of));
    }
  }, [listUrl, loadingOlder, nextCursor, readPage, record, setHistory]);

  /**
   * Shows a message as the server has it now, in its place: an undo or redo brought it back or changed
   * it. What happened to it while it was being asked for is newer, and stays.
   */
  const restore = useCallback(async (messageId: string) => {
    const url = latest.current.messageUrl?.(messageId);
    if (url === undefined || open.current !== listUrl) return;
    const mine = {};
    restoring.current.set(messageId, mine);
    const wanted = () => restoring.current.get(messageId) === mine;
    const since = record();
    try {
      const stored = (await withRetries(() => readJson(url), wanted)) as T;
      if (!wanted()) return;
      const row = applyAll(since, [stored], true).find(({ id }) => id === messageId);
      changeMessages((held, whole) => (row ? putInPlace(held, row, whole) : withoutMessage(held, messageId)));
    } catch (error) {
      if (!wanted()) return;
      // Deleted again since.
      if (error instanceof Refused && error.status === 404) changeMessages((held) => withoutMessage(held, messageId));
      else console.error('Failed to load a restored message:', error);
    } finally {
      recorders.current.delete(since);
      if (wanted()) restoring.current.delete(messageId);
    }
  }, [listUrl, record, changeMessages]);

  return {
    messages,
    opened: history.opened,
    failed: history.failed,
    retry,
    hasMore: nextCursor !== null,
    loadingOlder,
    loadOlder,
    changeMessages,
    changeWhile,
    addPending,
    confirm,
    receive,
    restore,
  };
}
