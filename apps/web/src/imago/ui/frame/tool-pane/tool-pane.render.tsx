import Link from '@/imago/routing/link';
import type { ReactNode } from 'react';
import { renderPaneHeader } from '../pane/pane-header';
import { ListBody } from '../list-pane/list-body';
import { listBodyClassFor, listPaneClass, type PaneVariant } from '../list-pane/list-pane-class';
import { cn } from '../../cn';

/**
 * Where a tool pane sits, as the shell hands it over: each pane passes it on to renderToolPane
 * whole, so a new head slot reaches every tool without touching them.
 */
export type ToolPaneChrome = {
  /** Close sidebar; the drawer variant leaves it out. */
  readonly close: ReactNode;
  /** Wide beside the chat alone, narrow beside the tool's open screen, or the phone drawer's list. */
  readonly variant?: PaneVariant;
  /** Ahead of the title: the phone screen's Open sidebar. */
  readonly leading?: ReactNode;
  /** Last in the head: the phone screen's Ask. */
  readonly trailing?: ReactNode;
};

/** What every drive tool's pane is given: its drive, its chrome and the head's scope switch. */
export type ToolPaneProps = ToolPaneChrome & {
  readonly driveId: string;
  /** The head's scope switch, for a tool that reads this drive or every drive. */
  readonly scope?: ReactNode;
};

/** The pane chrome a tool pane sits in: the 48px head with its title, actions and Close sidebar, then the body. */
export function renderToolPane({ title, label, actions, close, scope = null, variant = 'tree', leading = null, trailing = null, children }: ToolPaneChrome & {
  readonly title: string;
  /** The tool's scope switch beside the title: this drive or All drives. */
  readonly scope?: ReactNode;
  readonly label?: string;
  readonly actions?: ReactNode;
  readonly children?: ReactNode;
}): ReactNode {
  const drawer = variant === 'drawer';
  return (
    <section className={listPaneClass(variant)} aria-label={label ?? title}>
      {renderPaneHeader({ title, scope, leading, drawer, actions: <>{actions}{drawer ? null : close}{trailing}</> })}
      <ListBody className={listBodyClassFor(variant)}>{children}</ListBody>
    </section>
  );
}

const screenRowClass = (current: boolean): string =>
  cn(
    'flex h-8 items-center rounded-md px-2 text-sm no-underline hover:no-underline',
    current ? 'bg-accent-soft font-medium text-accent-deep' : 'text-ink hover:bg-fill',
  );

/** A pane row that opens the tool's whole screen in the middle (All activity, Everything in trash). */
export function renderToolScreenRow({ href, label, selected }: { readonly href: string; readonly label: string; readonly selected: boolean }): ReactNode {
  return (
    <Link href={href} prefetch={true} className={screenRowClass(selected)} aria-current={selected ? 'page' : undefined}>
      {label}
    </Link>
  );
}
