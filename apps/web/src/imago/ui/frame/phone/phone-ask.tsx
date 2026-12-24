'use client';

import Link from '@/imago/routing/link';
import type { ReactNode } from 'react';
import { ImagoOrb } from '../../metal/imago-orb/imago-orb';
import { usePage } from '../../files/page-object/page-object';
import { pageTabOf } from '../tabs/tab-label';
import { phoneHeadAskClass } from './phone-head-class';

export type PhoneAskProps =
  | { readonly href: string; readonly onPress?: undefined }
  /** Void action: Ask was pressed, and Imago opens full-screen over the page. */
  | { readonly onPress: () => void; readonly href?: undefined };

/**
 * "Ask" at the end of a phone head: on a section's list it opens the drive's chat; on a page it
 * opens Imago full-screen on that page. Imago is a screen of its own on a phone.
 */
export function PhoneAsk({ href, onPress }: PhoneAskProps): ReactNode {
  const content = (
    <>
      <ImagoOrb size="glyph" live />
      Ask
    </>
  );
  if (href === undefined) {
    return (
      <button type="button" className={phoneHeadAskClass} data-pane-focus="ask" data-tour="ask" onClick={onPress}>
        {content}
      </button>
    );
  }
  return (
    <Link href={href} prefetch={true} className={phoneHeadAskClass} data-tour="ask">
      {content}
    </Link>
  );
}

/** Pages that bring their own composer: Ask in their head would be a second message box. */
export const hasOwnComposer = (type: string | undefined): boolean => type === 'CHANNEL' || type === 'AI_CHAT';

/** Ask in a page's head, unless the page already has a message box of its own. */
export function PhonePageAsk({ pageId, onPress }: { readonly pageId: string; readonly onPress: () => void }): ReactNode {
  const { data } = usePage(pageId);
  return hasOwnComposer(pageTabOf(data)?.type) ? null : <PhoneAsk onPress={onPress} />;
}
