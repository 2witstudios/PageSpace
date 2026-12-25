'use client';

import Link from '@/imago/routing/link';
import type { ReactNode } from 'react';
import { useSidebarControl } from '../../frame/list-pane/sidebar-controls';
import type { PageTypeValue } from '@pagespace/lib/utils/enums';
import { agentIdOf, renderPageIcon } from '../../metal/page-icon';
import { pageTypeIcons } from '../../components/page-type-icon/page-type-icon';
import { cn } from '../../cn';
import { ObjectMenuRow } from '../../components/object-menu/object-menu-row';
import { PageObjectMenu } from '../page-object-menu/page-object-menu';
import type { FavoriteDm } from '../favorites/favorites';
import { renderAgentMark } from '../../components/agent-mark/agent-mark.render';
import { renderAvatar } from '../../components/avatar/avatar.render';
import { ObjectMenu } from '../../components/object-menu/object-menu';
import { objectMenuLabel } from '../../components/object-menu/object-menu-model';
import { withScope } from '../../frame/drives/section-scope';
import { useMessageMenu } from '../../messages/message-menu/message-menu';

/** An 11px uppercase group label that folds its group (SPEC v3 Files pane). */
export const paneGroupLabelClass =
  'flex w-full cursor-pointer items-center gap-1 border-0 bg-transparent px-2 pt-3 pb-1 text-left text-2xs font-medium tracking-wide text-ink-muted uppercase';

/** A favorite or recent: a 30px row holding its link (type icon, title, age) and its ⋯. */
export const paneRowClass = (current: boolean, roomy = false): string =>
  cn(
    'flex items-center gap-1 rounded-md px-2 text-sm no-underline hover:no-underline',
    roomy ? 'h-phone-row' : 'h-pane-row',
    current ? 'bg-accent-soft font-medium text-accent-deep' : 'text-ink hover:bg-fill',
  );

/** The row's link: fills the row beside its ⋯, in the row's ink. */
export const paneRowLinkClass =
  'flex min-w-0 flex-1 items-center gap-2 self-stretch text-inherit no-underline hover:no-underline';

export function PaneGroup({ label, children, stateKey }: { readonly label: string; readonly children: ReactNode; readonly stateKey?: string }) {
  const [open, setOpen] = useSidebarControl(stateKey, true);
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-px">
      <button type="button" className={paneGroupLabelClass} aria-expanded={open} onClick={() => setOpen(!open)}>
        {label}
      </button>
      {open ? children : null}
    </div>
  );
}

export type PaneRowProps = {
  /** The page and its drive: the row's ⋯ opens the page menu. */
  readonly driveId: string;
  readonly pageId: string;
  readonly href: string;
  readonly title: string;
  readonly type: PageTypeValue;
  readonly current: boolean;
  /** The age beside a recent (now, 1h); none for a favorite. */
  readonly meta?: string;
  /** A phone row: 44px tall. */
  readonly roomy?: boolean;
};

/**
 * A favorite or recent: its link opens the page, and its ⋯ (or a right-click, long-press,
 * Shift+F10, the menu key) the page head's full action set (IMX-6.3).
 */
export function PaneRow({ driveId, pageId, href, title, type, current, meta, roomy = false }: PaneRowProps) {
  const look = pageTypeIcons[type];
  const name = type === 'CHANNEL' ? `#${title}` : title;
  return (
    <ObjectMenuRow className={paneRowClass(current, roomy)}>
      <Link href={href} prefetch={true} className={paneRowLinkClass} aria-current={current ? 'page' : undefined}>
        <span className={look.hue} aria-hidden="true">
          {renderPageIcon({ icon: look.icon, size: 15, agentId: agentIdOf({ id: pageId, type }) })}
        </span>
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {meta === undefined ? null : <span className="text-xs text-ink-faint">{meta}</span>}
      </Link>
      <PageObjectMenu driveId={driveId} pageId={pageId} title={name} />
    </ObjectMenuRow>
  );
}

export type PaneDmRowProps = {
  readonly dm: FavoriteDm;
  /** The viewer's drive choice, which opening the DM keeps; null for All drives. */
  readonly driveId: string | null;
  readonly roomy?: boolean;
};

/** A favorited DM: its link opens the conversation, and its ⋯ is the Messages list's menu for it. */
export function PaneDmRow({ dm, driveId, roomy = false }: PaneDmRowProps) {
  const { menuFor, dialogs } = useMessageMenu({ driveId, selectedConversationId: null });
  const { id, name, avatarUrl, accountType, userId } = dm;
  const href = withScope(`/dm/${encodeURIComponent(id)}`, driveId);
  return (
    <ObjectMenuRow className={paneRowClass(false, roomy)}>
      <Link href={href} prefetch={true} className={paneRowLinkClass} aria-label={name}>
        {renderAvatar({ name, size: 'xs', src: avatarUrl ?? undefined })}
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {renderAgentMark({ accountType })}
      </Link>
      <ObjectMenu label={objectMenuLabel(name)} groups={menuFor({ id, kind: 'dm', name, href, otherUserId: userId, unreadCount: null })} />
      {dialogs}
    </ObjectMenuRow>
  );
}
