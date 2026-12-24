import type { ReactNode } from 'react';
import Link from '@/imago/routing/link';
import { renderAvatar } from '../../../components/avatar/avatar.render';
import { renderIcon } from '../../../components/icon/icon.render';
import { pageTypeIcons } from '../../../components/page-type-icon/page-type-icon';
import { ageLabel } from '../../../files/recents/recents';
import { agentIdOf, renderPageIcon } from '../../../metal/page-icon';
import { RECENT_LIMIT, type RecentItem } from './recent';
import { recentAgeClass, recentClass, recentIconClass, recentLabelClass, recentRowClass, recentRowsClass, recentTitleClass } from './recent-class';

export type RecentRenderProps = {
  /** Null until the first answer: the group keeps its place. */
  readonly items: readonly RecentItem[] | null;
  /** The sidebar opened before the first answer: fewer rows keep the room all of them would take. */
  readonly held?: boolean;
  readonly now: Date;
  /** Void action: shows a chat. */
  readonly onChat: (conversationId: string) => void;
};

const renderMark = (item: RecentItem): ReactNode => {
  if (item.kind === 'dm') return renderAvatar({ name: item.title, size: 'xs', src: item.avatarUrl ?? undefined });
  if (item.kind === 'chat' || item.type === undefined) return renderIcon({ name: 'chat', size: 16 });
  const look = pageTypeIcons[item.type];
  return <span className={look.hue}>{renderPageIcon({ icon: look.icon, size: 16, agentId: agentIdOf({ id: item.id, type: item.type }) })}</span>;
};

const renderItem = (item: RecentItem, { now, onChat }: RecentRenderProps): ReactNode => {
  const { href } = item;
  const inner = (
    <>
      <span className={recentIconClass} aria-hidden="true">{renderMark(item)}</span>
      <span className={recentTitleClass}>{item.title}</span>
      <span className={recentAgeClass}>{ageLabel(item.at, now)}</span>
    </>
  );
  return href === null ? (
    <button type="button" className={recentRowClass} onClick={() => onChat(item.id)}>{inner}</button>
  ) : (
    <Link href={href} prefetch={true} className={recentRowClass}>{inner}</Link>
  );
};

/**
 * "Recent", at the top of the phone sidebar's list: what the viewer used last, whatever section it
 * is in. While it loads it holds the room its rows will take; with nothing to show it is not there.
 */
export function renderRecent(props: RecentRenderProps): ReactNode {
  const { items } = props;
  if (items === null) {
    return (
      <div className={recentClass} data-recent="loading" aria-hidden="true">
        <p className={recentLabelClass}>Recent</p>
        {Array.from({ length: RECENT_LIMIT }, (_, at) => <div key={at} className={recentRowClass} />)}
      </div>
    );
  }
  if (items.length === 0) return null;
  return (
    <section className={recentClass} aria-label="Recent" data-recent="">
      <h2 className={recentLabelClass}>Recent</h2>
      <ul className={recentRowsClass}>
        {items.map((item) => <li key={item.key}>{renderItem(item, props)}</li>)}
      </ul>
      {props.held === true
        ? Array.from({ length: Math.max(0, RECENT_LIMIT - items.length) }, (_, at) => <div key={at} className={recentRowClass} aria-hidden="true" />)
        : null}
    </section>
  );
}
