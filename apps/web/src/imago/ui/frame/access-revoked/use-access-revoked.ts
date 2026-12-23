'use client';

import { useRef } from 'react';
import { useSWRConfig, type Arguments } from 'swr';
import { toast } from 'sonner';
import { useApiClient } from '@/imago/api/swr-provider';
import { useSocketEvent } from '@/imago/realtime/realtime-provider';
import { useConversationMessagesStore } from '@/imago/retained/stores/useConversationMessagesStore';
import { useDriveStore } from '@/imago/retained/hooks/useDrive';
import { useRouter } from '@/imago/routing/navigation';
import { conversationRoom } from '@pagespace/lib/realtime/rooms';
import { pageKey } from '../../files/page-object/page-object';
import { DRIVES } from '../drives/drives';
import type { Stage } from '../stage/stage';
import { sectionPath } from '../tabs/tabs-model';

/** What every conversation's room name starts with. */
const CONVERSATION_ROOM = conversationRoom('');

type Entry = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Entry => typeof value === 'object' && value !== null;

const textOf = (value: unknown, field: string): string | null => {
  const text = isRecord(value) ? value[field] : undefined;
  return typeof text === 'string' && text !== '' ? text : null;
};

/** Whether a cache key is about `id`: a segment or a query value of its path, or a part of its tuple. */
const isAbout = (key: Arguments, id: string): boolean => {
  if (typeof key === 'string') return key.split(/[/?&=]/).includes(encodeURIComponent(id));
  return Array.isArray(key) && key.some((part: unknown) => part === id || (typeof part === 'string' && isAbout(part, id)));
};

const say = (name: string | null, fallback: string, id: string) =>
  toast.error(`You no longer have access to ${name === null ? fallback : `“${name}”`}`, { id: `access-revoked:${id}` });

/**
 * What the shell does when the viewer loses a drive, a page or a shared conversation: says so,
 * drops what was loaded of it and leaves the screen that showed it. Realtime sends one
 * `access_revoked` per room the viewer was put out of, in any order, so one loss arrives several
 * times. For an unshared conversation the agent page goes back to a new chat itself, since only
 * it knows which one it shows.
 */
export function useAccessRevoked(stage: Stage, homeDriveId: string | null): void {
  const router = useRouter();
  const client = useApiClient();
  const { cache, mutate } = useSWRConfig();
  // Losses already handled. One counts again only once the drive or page has been loaded again.
  const lost = useRef(new Set<string>());
  const checking = useRef(new Set<string>());
  const latest = useRef({ stage, homeDriveId });
  latest.current = { stage, homeDriveId };

  const loaded = (key: string): unknown => cache.get(key)?.data;
  const drop = (id: string, alsoOf: (data: unknown) => boolean = () => false) =>
    mutate(
      (key) => key !== DRIVES && (isAbout(key, id) || (typeof key === 'string' && alsoOf(loaded(key)))),
      undefined,
      { revalidate: false },
    );

  const loseDrive = (driveId: string) => {
    const drives = loaded(DRIVES);
    const entry = Array.isArray(drives) ? drives.find((drive: unknown) => textOf(drive, 'id') === driveId) : undefined;
    if (entry === undefined && lost.current.has(driveId)) return;
    lost.current.add(driveId);
    say(textOf(entry, 'name'), 'this drive', driveId);
    if (latest.current.stage.driveId === driveId) router.replace('/');
    void drop(driveId, (data) => textOf(data, 'driveId') === driveId);
    useDriveStore.getState().removeDrive(driveId);
    void mutate(
      DRIVES,
      (current: unknown) => (Array.isArray(current) ? current.filter((drive: unknown) => textOf(drive, 'id') !== driveId) : current),
    );
  };

  const losePage = async (pageId: string) => {
    if (checking.current.has(pageId)) return;
    if (lost.current.has(pageId) && loaded(pageKey(pageId)) === undefined) return;
    checking.current.add(pageId);
    try {
      // The event says a grant went, not that it was the only one: the server says what is left.
      await client.apiFetch(pageKey(pageId));
    } catch {
      lost.current.add(pageId);
      say(textOf(loaded(pageKey(pageId)), 'title'), 'this page', pageId);
      const { stage: open, homeDriveId: home } = latest.current;
      if (open.object?.kind === 'page' && open.object.pageId === pageId) router.replace(sectionPath(open, home));
      void drop(pageId);
      void mutate(DRIVES);
    } finally {
      checking.current.delete(pageId);
    }
  };

  // Only its owner may read an unshared conversation (canAccessConversation), so there is nothing to check.
  const loseConversation = (conversationId: string) => {
    toast.error('This conversation is no longer shared with you', { id: `access-revoked:${conversationId}` });
    const store = useConversationMessagesStore.getState();
    if (store.hasEntry(conversationId)) {
      store.applyLoad(conversationId, store.startLoad(conversationId), [], { hasMore: false, nextCursor: null });
    }
    void drop(conversationId);
  };

  useSocketEvent('access_revoked', (payload: unknown) => {
    if (!isRecord(payload)) return;
    const room = textOf(payload, 'room');
    if (payload.reason === 'conversation_unshared') {
      if (room?.startsWith(CONVERSATION_ROOM)) loseConversation(room.slice(CONVERSATION_ROOM.length));
      return;
    }
    const pageId = textOf(payload.metadata, 'pageId');
    if (payload.reason !== 'member_removed') {
      if (pageId !== null) void losePage(pageId);
      return;
    }
    const { object, driveId: openDriveId } = latest.current.stage;
    const driveId =
      textOf(payload.metadata, 'driveId') ??
      (pageId === null ? null : textOf(loaded(pageKey(pageId)), 'driveId')) ??
      (object?.kind === 'page' && object.pageId === pageId ? openDriveId : null);
    if (driveId !== null) loseDrive(driveId);
  });
}
