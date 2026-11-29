import type { ReactNode } from 'react';
import {
  phoneCountChipClass,
  phoneCrumbClass,
  phoneParentClass,
  phonePresenceClass,
  phoneTitleClass,
} from './phone-doc-class';
import { phoneHeadClass, phoneHeadControlClass } from './phone-head-class';

export type PhoneDocHeadRenderProps = {
  /** Open sidebar: the drawer holds the way back to the page's section and everything else. */
  readonly leading: ReactNode;
  /** The folder the page sits in; none for a top-level page. */
  readonly parent: string | null;
  readonly title: string;
  /** Who is on the page (collaborative pages only). */
  readonly presence: ReactNode;
  /** How many pages are open. */
  readonly count: number;
  /** Void action: the count button was pressed. */
  readonly onOpenPages: () => void;
  /** The "Page actions" control; null until the page and its drive are known. */
  readonly actions: ReactNode;
  /** Ask, top-right: Imago full-screen on this page; null on a page with its own composer. */
  readonly ask: ReactNode;
};

/**
 * The 52px head of a page on a phone (C-Resp-Phone-Doc): Open sidebar, the parent folder over the
 * title, presence, the open-pages count, Page actions and Ask. The drawer replaces Back and Close
 * page, and the tab strip collapses to the count.
 */
export function renderPhoneDocHead(props: PhoneDocHeadRenderProps): ReactNode {
  const { leading, parent, title, presence, count, onOpenPages, actions, ask } = props;
  return (
    <header className={phoneHeadClass}>
      {leading}
      <div className={phoneCrumbClass}>
        {parent === null ? null : <span className={phoneParentClass}>{parent}</span>}
        <span className={phoneTitleClass}>{title}</span>
      </div>
      {presence === null ? null : <span className={phonePresenceClass}>{presence}</span>}
      <button type="button" className={phoneHeadControlClass} aria-label={`${count} open pages`} onClick={onOpenPages}>
        <span className={phoneCountChipClass}>{count}</span>
      </button>
      {actions}
      {ask}
    </header>
  );
}
