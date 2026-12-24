import type { ReactNode } from 'react';
import { buttonClass } from '../../components/button/button-class';
import { renderIconButton } from '../../components/icon-button/icon-button.render';
import { WHATS_NEW_URL, WHERE_DID_IT_GO_URL } from './switch-notice-model';
import {
  switchNoticeActionsClass,
  switchNoticeBodyClass,
  switchNoticeClass,
  switchNoticeLinkClass,
  switchNoticeLinksClass,
  switchNoticeTextClass,
  switchNoticeTitleClass,
} from './switch-notice-class';

const TITLE_ID = 'switch-notice-title';

export type SwitchNoticeRenderProps = {
  /** Void action: the person is done with the card; it never shows again. */
  readonly onDismiss: () => void;
  /**
   * Whether to link the website. False in the iOS and Android apps: those pages
   * carry the marketing nav, and Pricing must not be reachable from the app.
   */
  readonly links: boolean;
};

/** The marketing pages open beside the app, so the person keeps their place. */
const outLink = (href: string, label: string): ReactNode => (
  <li>
    <a href={href} target="_blank" rel="noopener noreferrer" className={switchNoticeLinkClass}>
      {label}
    </a>
  </li>
);

/** "Welcome to the new PageSpace": what changed, where things went, and a way to close it. */
export function renderSwitchNotice({ onDismiss, links }: SwitchNoticeRenderProps): ReactNode {
  return (
    <section aria-labelledby={TITLE_ID} data-switch-notice="" className={switchNoticeClass}>
      <div className={switchNoticeTextClass}>
        <h2 id={TITLE_ID} className={switchNoticeTitleClass}>Welcome to the new PageSpace</h2>
        <p className={switchNoticeBodyClass}>
          Chat, pages, messages and tasks now sit side by side, with Imago, your assistant, beside everything you open.
          Your drives, pages and conversations are all where you left them.
        </p>
        {links ? (
          <ul className={switchNoticeLinksClass}>
            {outLink(WHATS_NEW_URL, 'What changed')}
            {outLink(WHERE_DID_IT_GO_URL, 'Where did X go?')}
          </ul>
        ) : null}
      </div>
      <div className={switchNoticeActionsClass}>
        <button type="button" className={buttonClass('secondary')} onClick={onDismiss}>
          Got it
        </button>
        {renderIconButton({ name: 'close', label: 'Dismiss', onClick: onDismiss })}
      </div>
    </section>
  );
}
