'use client';

import type { ReactNode } from 'react';
import { renderIcon } from '../../components/icon/icon.render';
import { usePage } from '../../files/page-object/page-object';
import { pageTabOf } from '../tabs/tab-label';
import { phoneHeadControlClass } from './phone-head-class';

export type PhoneChatBackProps = {
  readonly pageId: string;
  /** Void action: Back was pressed, and the page returns in place of Imago. */
  readonly onBack: () => void;
};

/** "Back to {page}" in the full-screen Imago head (C-Resp-Phone-Chat). */
export function PhoneChatBack({ pageId, onBack }: PhoneChatBackProps): ReactNode {
  const { data } = usePage(pageId);
  const title = pageTabOf(data)?.title;
  return (
    <button type="button" className={phoneHeadControlClass} data-pane-focus="back" aria-label={title === undefined ? 'Back to page' : `Back to ${title}`} onClick={onBack}>
      {renderIcon({ name: 'chevronLeft', size: 20 })}
    </button>
  );
}
