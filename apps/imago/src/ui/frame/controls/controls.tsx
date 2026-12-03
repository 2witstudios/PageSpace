'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { ImagoOrb } from '../../metal/imago-orb/imago-orb';
import { renderIcon } from '../../components/icon/icon.render';
import { dispatch, transactions } from '../../store/transactions';
import type { HideableSection } from '../stage/stage';
import { usePhone } from '../viewport/use-viewport-tier';
import { askPillClass, headControlClass, headDividerClass } from './controls-class';

/**
 * The three kinds of column control (SPEC v3.2), never mixed: the left pane collapses
 * (left-panel icon), every middle area closes (×), and Imago docked collapses to the right
 * (right-panel icon), leaving the Ask pill.
 *
 * A phone has no columns to collapse: one screen fills it and the left drawer (Open sidebar, in
 * every phone head) moves between them, so the sidebar and Imago controls render nothing there.
 * Close page stays on the screens whose head is not a page's, as a one-tap way back to the
 * section's list.
 */

/** At the end of a left pane's head. */
export function CloseSidebar({ section }: { readonly section: HideableSection }): ReactNode {
  if (usePhone()) return null;
  return (
    <button type="button" className={headControlClass} aria-label="Close sidebar" title="Close sidebar" onClick={() => dispatch(transactions.collapseSection, section)}>
      {renderIcon({ name: 'panelLeftClose', size: 16 })}
    </button>
  );
}

/** At the start of the first visible head while the pane is closed. */
export function ShowSidebar({ section }: { readonly section: HideableSection }): ReactNode {
  if (usePhone()) return null;
  return (
    <button type="button" className={`${headControlClass} -ml-2`} data-pane-focus="sidebar" aria-label="Show sidebar" title="Show sidebar" onClick={() => dispatch(transactions.expandSection, section)}>
      {renderIcon({ name: 'panelLeftOpen', size: 16 })}
    </button>
  );
}

/** At the end of Imago's head while it is docked beside a page. */
export function CollapseImago(): ReactNode {
  if (usePhone()) return null;
  return (
    <button type="button" className={headControlClass} aria-label="Collapse Imago" title="Collapse Imago" onClick={() => dispatch(transactions.collapseImago, undefined)}>
      {renderIcon({ name: 'panelRightClose', size: 16 })}
    </button>
  );
}

/** At the end of Imago's head while it fills the middle. */
export function CloseImago(): ReactNode {
  if (usePhone()) return null;
  return (
    <button type="button" className={headControlClass} aria-label="Close Imago" title="Close Imago" onClick={() => dispatch(transactions.closeImago, undefined)}>
      {renderIcon({ name: 'close', size: 12 })}
    </button>
  );
}

/** In the page head while Imago is collapsed: brings it back docked. */
export function AskPill({ label = 'Ask' }: { readonly label?: string }): ReactNode {
  if (usePhone()) return null;
  return (
    <button type="button" className={askPillClass} data-pane-focus="ask" onClick={() => dispatch(transactions.expandImago, undefined)}>
      <ImagoOrb size="glyph" live />
      {label}
    </button>
  );
}

/**
 * At the end of the page head: the page leaves the middle for its section, keeping its tab,
 * and Imago takes the middle: closing the page reopens Imago whether it was collapsed beside
 * the page or closed on an earlier ground, so the middle is never left empty by this.
 */
export function ClosePage({ href, navigate }: { readonly href: string; readonly navigate?: (href: string) => void }): ReactNode {
  return (
    <>
      <span className={headDividerClass} aria-hidden="true" />
      <Link href={href} prefetch={true} className={headControlClass} aria-label="Close page" title="Close page" onNavigate={navigate === undefined ? undefined : (event) => { event.preventDefault(); navigate(href); }}>
        {renderIcon({ name: 'close', size: 12 })}
      </Link>
    </>
  );
}
