import Link from '@/imago/routing/link';
import type { ReactNode } from 'react';
import { renderAgentMark } from '../../components/agent-mark/agent-mark.render';
import { renderAvatar } from '../../components/avatar/avatar.render';
import { renderButton } from '../../components/button/button.render';
import { iconButtonClass } from '../../components/icon-button/icon-button-class';
import { renderIcon } from '../../components/icon/icon.render';
import { listGroupRowsClass } from '../../components/list-group/list-group-class';
import { renderUnreadCount } from '../../components/unread-count/unread-count.render';
import { cn } from '../../cn';
import { ObjectMenu } from '../../components/object-menu/object-menu';
import { ObjectMenuRow } from '../../components/object-menu/object-menu-row';
import { objectMenuLabel, type ObjectMenuGroups } from '../../components/object-menu/object-menu-model';
import {
  messageGlyphClass,
  messageGroupChevronClass,
  messageGroupToggleClass,
  messageItemClass,
  messageNameClass,
  messageRowClass,
  messageThreadsClass,
  messagesNoteClass,
} from './messages-pane-class';

/** One channel or DM, ready to draw. */
export type MessageRowView = {
  readonly id: string;
  readonly kind: 'channel' | 'dm';
  readonly name: string;
  /** Imago's own path: Link makes it an address. */
  readonly href: string;
  readonly avatarUrl: string | null;
  /** A DM partner's `users.accountType`: `agent` draws the agent marker (Agent Signup Phase 2c). */
  readonly accountType?: string;
  /** A DM partner's user id, for Report and Block; null when they are gone. */
  readonly otherUserId?: string | null;
  readonly unreadCount: number;
  /** Threads in it holding replies the viewer has not opened. */
  readonly threadReplies?: number;
  /** The thread open as the object. */
  readonly selected: boolean;
};

/** A group's rows, or why it has none. */
export type MessagesSectionView =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly retry: () => void }
  | { readonly status: 'ready'; readonly rows: readonly MessageRowView[] };

/** What a group says when it has no rows. */
export type MessagesGroupNotes = Readonly<Record<'loading' | 'error' | 'empty', string>>;

/** One foldable group: a drive's channels, or the viewer's DMs. */
export type MessagesGroupView = {
  /** Stable across routes (message-groups.ts), so a fold follows the viewer. */
  readonly key: string;
  readonly label: string;
  readonly open: boolean;
  /** Void action: fold the group, or open it. */
  readonly toggle: () => void;
  readonly section: MessagesSectionView;
  readonly notes: MessagesGroupNotes;
};

/** A row's menu entries (Open, Mark as read or unread, Favorite, Report, Block). */
export type MessageMenuFor = (row: MessageRowView) => ObjectMenuGroups;

export type MessagesPaneRenderProps = {
  /** The channels groups first, then Direct messages. */
  readonly groups: readonly MessagesGroupView[];
  /** Each row's object menu (IMX-6.4); without it rows are plain links. */
  readonly menuFor?: MessageMenuFor;
};

export const channelNotes: MessagesGroupNotes = {
  loading: 'Loading channels…',
  error: 'Could not load channels.',
  empty: 'No channels yet.',
};

export const directNotes: MessagesGroupNotes = {
  loading: 'Loading direct messages…',
  error: 'Could not load direct messages.',
  empty: 'No direct messages yet.',
};

/* The list stays calm, as the canvases draw it: a glyph, the name and an
   unread count, with no previews or times. The open thread is being read,
   so it draws no count; its name still carries it. Replies inside a thread
   have their own quiet count, on the open row too: opening a channel does not
   open its threads. */
const renderLink = ({ kind, name, href, avatarUrl, accountType, unreadCount, threadReplies = 0, selected }: MessageRowView): ReactNode => {
  const unread = unreadCount > 0;
  const spoken = [
    name,
    ...(unread ? [`${unreadCount} unread`] : []),
    ...(threadReplies > 0 ? [`${threadReplies} ${threadReplies === 1 ? 'thread' : 'threads'} with new replies`] : []),
  ].join(', ');
  return (
    <Link
      href={href}
      prefetch
      className={messageRowClass({ selected, unread })}
      aria-current={selected ? 'page' : undefined}
      aria-label={spoken}
    >
      {kind === 'channel'
        ? renderIcon({ name: 'hash', className: messageGlyphClass })
        : renderAvatar({ name, size: 'xs', src: avatarUrl ?? undefined })}
      <span className={messageNameClass}>{name}</span>
      {renderAgentMark({ accountType })}
      {threadReplies > 0 ? (
        <span aria-hidden="true" className={messageThreadsClass}>
          {renderIcon({ name: 'chat', size: 12 })}
          {threadReplies}
        </span>
      ) : null}
      {selected ? null : renderUnreadCount({ count: unreadCount })}
    </Link>
  );
};

/** A row with a menu opens it from its ⋯, right-click, long-press, Shift+F10 and the menu key. */
const renderRow = (row: MessageRowView, menuFor: MessageMenuFor | undefined): ReactNode =>
  menuFor === undefined ? (
    <li key={`${row.kind}:${row.id}`}>{renderLink(row)}</li>
  ) : (
    <ObjectMenuRow key={`${row.kind}:${row.id}`} as="li" className={messageItemClass}>
      {renderLink(row)}
      <ObjectMenu label={objectMenuLabel(row.name)} groups={menuFor(row)} />
    </ObjectMenuRow>
  );

/** The Messages head's + : a new conversation, which the /dm/new page starts. */
export function renderNewMessageLink(href = '/dm/new'): ReactNode {
  return (
    <Link href={href} aria-label="New message" title="New message" className={iconButtonClass('quiet')}>
      {renderIcon({ name: 'plus' })}
    </Link>
  );
}

/** The unread a folded group hides: every row's count but the open thread's. */
const hiddenUnread = (section: MessagesSectionView): number =>
  section.status === 'ready'
    ? section.rows.reduce((total, row) => total + (row.selected ? 0 : row.unreadCount), 0)
    : 0;

const renderBody = (section: MessagesSectionView, notes: MessagesGroupNotes, menuFor: MessageMenuFor | undefined): ReactNode => {
  if (section.status === 'loading') return <p role="status" className={messagesNoteClass}>{notes.loading}</p>;
  if (section.status === 'error')
    return (
      <>
        <p role="alert" className={messagesNoteClass}>{notes.error}</p>
        {renderButton({ variant: 'ghost', onClick: section.retry, children: 'Try again' })}
      </>
    );
  if (section.rows.length === 0) return <p className={messagesNoteClass}>{notes.empty}</p>;
  return <ul className={listGroupRowsClass}>{section.rows.map((row) => renderRow(row, menuFor))}</ul>;
};

/** A group's label is its fold control; folded, it carries what unread the group hides. */
const renderGroup = ({ key, label, open, toggle, section, notes }: MessagesGroupView, menuFor: MessageMenuFor | undefined): ReactNode => {
  const hidden = open ? 0 : hiddenUnread(section);
  return (
    <section key={key} aria-label={label}>
      <h2>
        <button
          type="button"
          aria-expanded={open}
          aria-label={hidden > 0 ? `${label}, ${hidden} unread` : label}
          className={messageGroupToggleClass}
          onClick={toggle}
        >
          {renderIcon({ name: 'chevronRight', size: 12, className: cn(messageGroupChevronClass, open && 'rotate-90') })}
          <span className={messageNameClass}>{label}</span>
          {renderUnreadCount({ count: hidden })}
        </button>
      </h2>
      {open ? renderBody(section, notes, menuFor) : null}
    </section>
  );
};

/**
 * The Messages section's list, the same on every Messages route: the channels
 * (the current drive's, or every drive's on Home and the user-level /dm
 * routes, one group per drive), then the viewer's direct messages. Each group
 * folds from its sentence-case label (myimago ADR 0029 decision 11), with a
 * note when it has no rows.
 */
export function renderMessagesPane({ groups, menuFor }: MessagesPaneRenderProps): ReactNode {
  return <div className="flex flex-col gap-2">{groups.map((group) => renderGroup(group, menuFor))}</div>;
}
