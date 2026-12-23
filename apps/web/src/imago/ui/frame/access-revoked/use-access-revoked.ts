'use client';

import { useCallback, useEffect, useRef } from 'react';
import useSWR, { useSWRConfig, type Arguments } from 'swr';
import { toast } from 'sonner';
import { useApiClient } from '@/imago/api/swr-provider';
import { ApiError } from '@/imago/api/errors';
import { onAccessSignal } from '@/imago/lib/access-signals';
import { PAGE_ACTIVITY_ROOM, useDriveRoom, useReconnect, useRooms, useSocketEvent } from '@/imago/realtime/realtime-provider';
import { copyText } from '@/imago/retained/components/ai/shared/chat/copy-text';
import { useConversationMessagesStore } from '@/imago/retained/stores/useConversationMessagesStore';
import { useDriveStore } from '@/imago/retained/hooks/useDrive';
import { useRetainedChatSelection, type RetainedChatSelection } from '@/imago/retained-adapters/session-selection';
import { useRouter } from '@/imago/routing/navigation';
import { conversationRoom } from '@pagespace/lib/realtime/rooms';
import { getUiState } from '../../store/store';
import { dispatch, transactions } from '../../store/transactions';
import { permissionsPath } from '../../files/document-edit/document-api';
import { FAVORITES } from '../../files/favorites/favorites';
import { pageKey } from '../../files/page-object/page-object';
import { RECENTS } from '../../files/recents/recents';
import { DRIVES } from '../drives/drives';
import { withAllDrives } from '../drives/section-scope';
import { stageFor, type Stage } from '../stage/stage';
import { sectionPath } from '../tabs/tabs-model';
import { useOpenPageIds } from './open-pages';
import { copyableText, discardDocument, unsavedDocument, unsavedPageIds } from './unsaved-text';

/** What every conversation's room name starts with. */
const CONVERSATION_ROOM = conversationRoom('');

/** How long to wait before reconnecting after realtime closed the connection over a lost page. */
export const REJOIN_DELAY_MS = 2000;

type Entry = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Entry => typeof value === 'object' && value !== null;

const textOf = (value: unknown, field: string): string | null => {
  const text = isRecord(value) ? value[field] : undefined;
  return typeof text === 'string' && text !== '' ? text : null;
};

const entryOf = (list: unknown, id: string): unknown =>
  Array.isArray(list) ? list.find((entry: unknown) => textOf(entry, 'id') === id) : undefined;

const driveKey = (driveId: string): string => `/api/drives/${encodeURIComponent(driveId)}`;

const quoted = (name: string | null, fallback: string): string => (name === null ? fallback : `“${name}”`);

/** Whether a cache key is about `id`: a segment or a query value of its path, or a part of its tuple. */
const isAbout = (key: Arguments, id: string): boolean => {
  if (typeof key === 'string') return key.split(/[/?&=]/).includes(encodeURIComponent(id));
  return Array.isArray(key) && key.some((part: unknown) => part === id || (typeof part === 'string' && isAbout(part, id)));
};

const MIXED_LISTS: ReadonlySet<unknown> = new Set(['imago:channels', 'imago:drive-tasks', 'imago:task-view-counts']);

/** Lists that name pages of every drive. */
const isMixedList = (key: Arguments): boolean =>
  key === FAVORITES || key === RECENTS || (Array.isArray(key) && MIXED_LISTS.has(key[0]));

/** An agent's conversations, loaded page by page: SWR keeps such a list under its own key, which a filter never sees. */
const isConversationList = (cacheKey: string): boolean =>
  cacheKey.startsWith('$inf$') && cacheKey.includes('"imago:agent-conversations"');

/**
 * Whether the server refused the page itself. A refusal with a code asks something of the viewer
 * first (an organization's sign-in), and any other failure says nothing about access.
 */
const isRefusal = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.code === null && (error.status === 403 || error.status === 404);

/**
 * Where someone goes when the drive they were in is gone: Home, the address the root redirects to.
 * Not the root itself, which is outside the shell's layout: going there takes the shell down, and
 * with it the messages, the only copy of any unsaved text among them.
 */
const homeAddress = (homeDriveId: string | null): string =>
  homeDriveId === null ? '/' : withAllDrives(`/${encodeURIComponent(homeDriveId)}`, true);

/** Refused to the viewer, or gone for everyone: deleted, or in the trash. */
type Loss = 'refused' | 'unavailable';

const lossOf = (refusal: ApiError): Loss => (refusal.status === 404 ? 'unavailable' : 'refused');

const lossMessage = (name: string | null, loss: Loss, kind: 'drive' | 'page'): string =>
  loss === 'unavailable'
    ? `${quoted(name, `This ${kind}`)} is no longer available`
    : `You no longer have access to ${quoted(name, `this ${kind}`)}`;

/** Says that a page's text was not saved, and stays until it is dismissed or the text is copied. */
const sayUnsaved = (pageId: string, name: string | null, text: string | null, why?: string) => {
  const id = `unsaved:${pageId}`;
  toast.error(`Your last changes to ${quoted(name, 'this page')} weren’t saved`, {
    id,
    description: why,
    duration: Infinity,
    closeButton: true,
    ...(text === null ? {} : {
      action: {
        label: 'Copy text',
        onClick: (event) => {
          // Pressing it would close the message; it closes once the text is safely copied.
          event.preventDefault();
          void copyText(text).then((copied) => {
            if (copied) toast.success('Text copied', { id, duration: 4000, action: undefined, description: undefined });
            else toast.error('The text could not be copied. Try again.', { id: `${id}:copy` });
          });
        },
      },
    }),
  });
};

/**
 * What the shell does when the viewer loses a drive, a page or a shared conversation: says so,
 * drops what was loaded of it, leaves the screen that showed it, and offers back any text it
 * could not save. It covers every page on screen or in a tab, a Console pane's included.
 *
 * Four things can tell it: realtime's `access_revoked`, a reconnect (which may have missed one),
 * a refused load and a refused save. None of them says what the viewer still has (a grant can go
 * while another remains), so each only prompts a question, and the server's answer decides.
 * Realtime sends one event per room the viewer was put out of, in any order, so one loss is
 * reported several times and handled once. For an unshared conversation the agent page goes back
 * to a new chat itself, since only it knows which one it shows.
 */
export function useAccessRevoked(stage: Stage, homeDriveId: string | null): void {
  const router = useRouter();
  const client = useApiClient();
  const reconnect = useReconnect();
  const { cache, mutate } = useSWRConfig();
  const openPageIds = useOpenPageIds();
  // Realtime tells only the rooms a tab is in: the open drive's, and each open page's. The
  // activity room, because realtime refuses it quietly where the page's own closes the connection.
  useDriveRoom(stage.driveId);
  useRooms(PAGE_ACTIVITY_ROOM, openPageIds);

  // Losses already handled. One counts again only once the drive or page has been loaded again.
  const lost = useRef(new Set<string>());
  const checking = useRef(new Map<string, Promise<void>>());
  const askAgain = useRef(new Set<string>());
  const refusedSaves = useRef(new Set<string>());
  const lostSinceConnect = useRef(false);
  const { data: drives } = useSWR<unknown>(DRIVES);
  const latest = useRef({ stage, homeDriveId, openPageIds, drives });
  latest.current = { stage, homeDriveId, openPageIds, drives };

  // The list can be read again, without a drive, before the event about that drive arrives: its
  // name has to outlast the list. And a drive that is listed again can be lost again.
  const driveNames = useRef(new Map<string, string | null>());
  useEffect(() => {
    if (!Array.isArray(drives)) return;
    for (const drive of drives as readonly unknown[]) {
      const id = textOf(drive, 'id');
      if (id === null) continue;
      driveNames.current.set(id, textOf(drive, 'name'));
      lost.current.delete(id);
    }
  }, [drives]);

  const loaded = (key: string): unknown => cache.get(key)?.data;
  const driveOf = (pageId: string): string | null => {
    const { object, driveId } = latest.current.stage;
    return textOf(loaded(pageKey(pageId)), 'driveId') ?? (object?.kind === 'page' && object.pageId === pageId ? driveId : null);
  };
  const isHandled = (id: string, entry: unknown) => entry === undefined && lost.current.has(id);
  const markLost = (id: string) => {
    lost.current.add(id);
    lostSinceConnect.current = true;
  };

  /**
   * Lets go of the chat in Imago's column if it is one of the lost ones, and reads the conversation
   * lists again. A chosen agent goes with them: the chat pane drops the one whose list is refused.
   */
  const releaseChats = (isLost: (chat: RetainedChatSelection) => boolean) => {
    const { selection, select } = useRetainedChatSelection.getState();
    if (selection !== null && isLost(selection)) select(null);
    for (const key of [...cache.keys()]) if (isConversationList(key)) void mutate(key);
  };

  /**
   * One question at a time per drive or page. Events that arrive meanwhile share one more, asked
   * after it: the server may have answered the first before what they report took effect.
   */
  const once = (id: string, ask: () => Promise<void>): Promise<void> => {
    const asked = checking.current.get(id);
    if (asked) {
      askAgain.current.add(id);
      return asked;
    }
    const asking = (async () => {
      do {
        askAgain.current.delete(id);
        await ask();
      } while (askAgain.current.has(id));
    })().finally(() => checking.current.delete(id));
    checking.current.set(id, asking);
    return asking;
  };

  /** Lets go of a page's document, offering back what the server never got. */
  const releaseDocument = (pageId: string) => {
    const unsaved = unsavedDocument(pageId);
    if (unsaved !== null) {
      const page = loaded(pageKey(pageId));
      sayUnsaved(pageId, textOf(page, 'title'), copyableText(unsaved, textOf(page, 'type')));
    }
    discardDocument(pageId);
  };

  const loseDrive = (driveId: string, loss: Loss) => {
    markLost(driveId);
    const name = driveNames.current.get(driveId) ?? null;
    toast.error(lossMessage(name, loss, 'drive'), { id: `access-revoked:${driveId}` });
    for (const pageId of new Set([...latest.current.openPageIds, ...unsavedPageIds()])) {
      if (driveOf(pageId) === driveId) releaseDocument(pageId);
    }
    const { stage: open, homeDriveId: home } = latest.current;
    if (open.driveId === driveId) router.replace(homeAddress(home));
    void mutate(
      (key) => key !== DRIVES && (isAbout(key, driveId) || (typeof key === 'string' && textOf(loaded(key), 'driveId') === driveId)),
      undefined,
    );
    void mutate(isMixedList);
    releaseChats((chat) => chat.driveId === driveId);
    closeTabs((tab) => tab.driveId === driveId);
    useDriveStore.getState().removeDrive(driveId);
  };

  /** Closes the tabs on what was lost; the place on screen moves by its own navigation. */
  const closeTabs = (isLost: (tab: Stage) => boolean) => {
    const { openTabs } = getUiState().resources;
    const kept = openTabs.filter((tab) => !isLost(stageFor(tab.path)));
    if (kept.length < openTabs.length) dispatch(transactions.setTabs, kept);
  };

  /**
   * Asks which drives the viewer has, handles each of `driveIds` that is gone, and returns those.
   * The list also leaves out a drive whose organization wants a new sign-in, without saying so;
   * only the drive's own answer tells that from a loss. A drive in the trash still answers.
   */
  const checkDrives = async (driveIds: readonly string[]): Promise<readonly string[]> => {
    const before = latest.current.drives;
    const drives = await client.apiFetch<unknown>(DRIVES).catch(() => undefined);
    if (!Array.isArray(drives)) return [];
    const missing = driveIds.filter((id) => entryOf(drives, id) === undefined);
    const losses = new Map<string, Loss>();
    await Promise.all(missing.map(async (id) => {
      try {
        const drive = await client.apiFetch<unknown>(driveKey(id));
        if (isRecord(drive) && drive.isTrashed === true) losses.set(id, 'unavailable');
      } catch (error) {
        if (isRefusal(error)) losses.set(id, lossOf(error));
      }
    }));
    // One that is missing but not gone stays listed, so the shell keeps showing it.
    const held = missing.filter((id) => !losses.has(id)).map((id) => entryOf(before, id)).filter((entry) => entry !== undefined);
    for (const [id, loss] of losses) if (!isHandled(id, entryOf(loaded(DRIVES), id))) loseDrive(id, loss);
    void mutate(DRIVES, [...drives, ...held], { revalidate: false });
    return [...losses.keys()];
  };

  const losePage = (pageId: string, driveId: string | null, loss: Loss) => {
    markLost(pageId);
    const name = textOf(loaded(pageKey(pageId)), 'title');
    toast.error(lossMessage(name, loss, 'page'), { id: `access-revoked:${pageId}` });
    releaseDocument(pageId);
    const { stage: open, homeDriveId: home } = latest.current;
    if (open.object?.kind === 'page' && open.object.pageId === pageId) router.replace(sectionPath(open, home));
    void mutate((key) => isAbout(key, pageId), undefined);
    // No page event follows a revoked grant, so the lists that name the page are asked for again.
    void mutate((key) => isMixedList(key) || (driveId !== null && !isAbout(key, pageId) && isAbout(key, driveId)));
    releaseChats((chat) => chat.agentId === pageId);
    closeTabs((tab) => tab.object?.kind === 'page' && tab.object.pageId === pageId);
  };

  const checkPage = (pageId: string): Promise<void> =>
    once(pageId, async () => {
      if (isHandled(pageId, loaded(pageKey(pageId)))) return;
      const driveId = driveOf(pageId);
      try {
        await client.apiFetch(pageKey(pageId));
      } catch (error) {
        if (!isRefusal(error)) return;
        // The page may have been all the viewer had of its drive, or the drive may be what went.
        const gone = driveId === null ? [] : await checkDrives([driveId]);
        if (gone.length === 0) losePage(pageId, driveId, lossOf(error));
        return;
      } finally {
        if (refusedSaves.current.delete(pageId)) {
          const unsaved = unsavedDocument(pageId);
          const page = loaded(pageKey(pageId));
          // Still readable: the text stays on screen, where it was typed.
          if (unsaved !== null) sayUnsaved(pageId, textOf(page, 'title'), copyableText(unsaved, textOf(page, 'type')), 'The server refused them.');
        }
      }
      // What the viewer may do there can have changed, even though they can still read it.
      void mutate(permissionsPath(pageId));
    });

  /** Asks about every page that is open or holds unsaved text, through the light permissions route. */
  const checkPages = async (among: (pageId: string) => boolean = () => true) => {
    const ids = [...new Set([...latest.current.openPageIds, ...unsavedPageIds()])].filter(
      (id) => loaded(pageKey(id)) !== undefined && among(id),
    );
    await Promise.all(ids.map(async (id) => {
      const rights = await client.apiFetch<unknown>(permissionsPath(id)).catch(() => undefined);
      if (isRecord(rights) && rights.canView === false) await checkPage(id);
    }));
  };

  const checkDrive = (driveId: string): Promise<void> =>
    once(driveId, async () => {
      if (isHandled(driveId, entryOf(loaded(DRIVES), driveId))) return;
      const gone = await checkDrives([driveId]);
      // Out as a member, but still let in to a page or two: the others are gone.
      if (gone.length === 0) await checkPages((id) => driveOf(id) === driveId);
    });

  const checkAll = (): Promise<void> =>
    once('all', async () => {
      const drives = [latest.current.stage.driveId, ...latest.current.openPageIds.map(driveOf), ...unsavedPageIds().map(driveOf)];
      await checkDrives([...new Set(drives)].filter((id) => id !== null));
      await checkPages();
    });

  // Only its owner may read an unshared conversation (canAccessConversation), so there is nothing to ask.
  const loseConversation = (conversationId: string) => {
    toast.error('This conversation is no longer shared with you', { id: `access-revoked:${conversationId}` });
    const store = useConversationMessagesStore.getState();
    if (store.hasEntry(conversationId)) {
      store.applyLoad(conversationId, store.startLoad(conversationId), [], { hasMore: false, nextCursor: null });
    }
    void mutate((key) => isAbout(key, conversationId), undefined, { revalidate: false });
    // A message sent now would go to a conversation the viewer cannot reach.
    if (getUiState().resources.chatConversationId === conversationId) dispatch(transactions.startNewChat, undefined);
    releaseChats((chat) => chat.conversationId === conversationId);
  };

  useSocketEvent('access_revoked', (payload: unknown) => {
    if (!isRecord(payload)) return;
    const room = textOf(payload, 'room');
    if (payload.reason === 'conversation_unshared') {
      if (room?.startsWith(CONVERSATION_ROOM)) loseConversation(room.slice(CONVERSATION_ROOM.length));
      return;
    }
    const pageId = textOf(payload.metadata, 'pageId');
    const driveId = textOf(payload.metadata, 'driveId') ?? (payload.reason === 'member_removed' && pageId !== null ? driveOf(pageId) : null);
    if (driveId !== null) void checkDrive(driveId);
    else if (pageId !== null) void checkPage(pageId);
  });

  // Anything taken away while the connection was down sent its event to nobody.
  const dropped = useRef(false);
  const rejoin = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useSocketEvent('connect', () => {
    if (!dropped.current) return;
    dropped.current = false;
    lostSinceConnect.current = false;
    void checkAll();
  });
  useSocketEvent('disconnect', (reason: unknown) => {
    dropped.current = true;
    // Realtime closes the connection of a view that rejoins a channel it lost, and socket.io does
    // not retry that. Once the view is gone, everything else still needs the connection.
    if (reason !== 'io server disconnect') return;
    void checkAll().then(() => {
      if (!lostSinceConnect.current) return;
      clearTimeout(rejoin.current);
      rejoin.current = setTimeout(reconnect, REJOIN_DELAY_MS);
    });
  });
  useEffect(() => () => clearTimeout(rejoin.current), []);

  const onSignal = useRef(checkPage);
  onSignal.current = checkPage;
  const refused = useCallback((pageId: string, saving: boolean) => {
    if (saving) refusedSaves.current.add(pageId);
    void onSignal.current(pageId);
  }, []);
  useEffect(() => onAccessSignal(({ kind, pageId }) => refused(pageId, kind === 'save-refused')), [refused]);
}
