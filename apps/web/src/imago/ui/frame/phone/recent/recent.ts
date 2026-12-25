import type { PageTypeValue } from '@pagespace/lib/utils/enums';
import type { AgentConversation } from '../../../chat/chat-model/chat';
import { drivePageHref, type RecentRow } from '../../../files/recents/recents';
import type { DirectThread } from '../../../messages/message-model/message';
import { withAllDrives, withDmScope } from '../../drives/section-scope';
import type { Stage } from '../../stage/stage';

/** How many the sidebar shows. */
export const RECENT_LIMIT = 5;

export type RecentItem = {
  /** Unique across kinds: page:id, dm:id, chat:id. */
  readonly key: string;
  readonly kind: 'page' | 'dm' | 'chat';
  readonly id: string;
  readonly title: string;
  /** When a page was last opened; when a DM or a chat was last active. */
  readonly at: string;
  /** Basepath-relative; null for a chat, which changes what the chat shows rather than its address. */
  readonly href: string | null;
  readonly type?: PageTypeValue;
  readonly avatarUrl?: string | null;
  readonly accountType?: string;
};

export type RecentSources = {
  /** The viewer's viewed pages, as the server lets them open them now. */
  readonly pages: readonly RecentRow[];
  readonly threads: readonly Pick<DirectThread, 'id' | 'name' | 'avatarUrl' | 'accountType' | 'lastMessageAt'>[];
  readonly chats: readonly Pick<AgentConversation, 'id' | 'title' | 'updatedAt'>[];
  /** The drive the sidebar looks at; null for every drive. */
  readonly driveId: string | null;
};

/** A page at the address of the section it belongs to, so its own list comes with it. */
const pageHref = ({ id, driveId, type }: RecentRow): string => {
  const at = (section: string) => `/${encodeURIComponent(driveId)}/${section}/${encodeURIComponent(id)}`;
  if (type === 'CHANNEL') return at('messages');
  return type === 'TASK_LIST' ? at('tasks') : drivePageHref(driveId, id);
};

/** Pages, channels, DMs and chats in one list, newest first. */
export const recentItems = ({ pages, threads, chats, driveId }: RecentSources): readonly RecentItem[] => {
  const items: RecentItem[] = [
    // Opening another drive's page would change the drive the sidebar looks at.
    ...pages.filter((page) => driveId === null || page.driveId === driveId).map((page): RecentItem => ({
      key: `page:${page.id}`,
      kind: 'page',
      id: page.id,
      title: page.type === 'CHANNEL' ? `#${page.title}` : page.title,
      at: page.viewedAt,
      href: withAllDrives(pageHref(page), driveId === null),
      type: page.type,
    })),
    ...threads.flatMap(({ id, name, avatarUrl, accountType, lastMessageAt }): RecentItem[] =>
      lastMessageAt === null ? [] : [{
        key: `dm:${id}`,
        kind: 'dm',
        id,
        title: name,
        at: lastMessageAt,
        href: withDmScope(`/dm/${encodeURIComponent(id)}`, driveId),
        avatarUrl,
        accountType,
      }]),
    ...chats.map(({ id, title, updatedAt }): RecentItem => ({ key: `chat:${id}`, kind: 'chat', id, title, at: updatedAt, href: null })),
  ];
  return items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
};

/** The item on the screen behind the sidebar; null on a list. `chatId` is the chat Imago shows. */
export const openRecentKey = (stage: Stage, chatId: string | null): string | null => {
  if (stage.object?.kind === 'page') return `page:${stage.object.pageId}`;
  if (stage.object?.kind === 'conversation') return `dm:${stage.object.conversationId}`;
  return stage.section === 'chat' && stage.object === null && stage.chats !== true && chatId !== null ? `chat:${chatId}` : null;
};

/** The keys to show, picked once as the sidebar opens. */
export const pickRecent = (items: readonly RecentItem[], openKey: string | null): readonly string[] =>
  items.filter((item) => item.key !== openKey).slice(0, RECENT_LIMIT).map((item) => item.key);

/** The picked items in the order they were picked; one the server stopped listing goes. */
export const heldRecent = (items: readonly RecentItem[], keys: readonly string[]): readonly RecentItem[] =>
  keys.flatMap((key) => items.find((item) => item.key === key) ?? []);
