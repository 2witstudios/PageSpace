import Link from '@/imago/routing/link';
import type { ReactNode, Ref, SyntheticEvent } from 'react';
import { renderAvatar } from '../../components/avatar/avatar.render';
import { renderRailTooltip } from '../rail-button/rail-button.render';
import {
  accountBadgeClass,
  accountEmailClass,
  accountHeadClass,
  accountItemClass,
  accountMenuClass,
  accountNameClass,
  avatarSummaryClass,
  creditsBuyClass,
  creditsCardClass,
  creditsFigureClass,
  creditsHeadClass,
  creditsNoteClass,
  drawerMenuClass,
  drawerAccountSummaryClass,
} from './avatar-menu-class';
import { countOf, type CreditsCard } from './avatar-menu-model';

export const ACCOUNT_PROFILE_PATH = '/account/profile';
export const PERSONALIZATION_PATH = '/account/personalization';
export const USAGE_PATH = '/account/usage';
export const BILLING_PATH = '/account/billing';
export const SETTINGS_PATH = '/account';

export type AvatarMenuRenderProps = {
  /** The signed-in user's name; null until the profile loads. */
  readonly name: string | null;
  readonly email: string | null;
  readonly image: string | null;
  readonly open: boolean;
  readonly onToggle: (open: boolean) => void;
  /** Void action: a row was followed, so the menu closes. */
  readonly onPick: () => void;
  /** Void action: Settings is being followed in this tab. */
  readonly onSettings?: () => void;
  /** The theme switcher, bound to the page's theme by the container. */
  readonly theme: ReactNode;
  /** The text-size control, bound to the page's text size by the container. */
  readonly textSize: ReactNode;
  /** Void action: revokes the session and leaves for sign-in. */
  readonly onSignOut: () => void;
  readonly signingOut: boolean;
  /**
   * The credits card and the Usage and Billing figures; null until billing is known to be on and
   * loaded. Credits billed to someone else offer neither Buy credits nor Billing.
   */
  readonly credits: CreditsCard | null;
  /**
   * A store may sell credits here (useBillingVisibility().showPurchases): Stripe on the web, App
   * Store packs in the iOS app with StoreKit. False where neither may (App Store guideline 3.1.1).
   */
  readonly canBuyCredits: boolean;
  /** The Stripe channel (useBillingVisibility().showBilling): the Billing row opens a Stripe page. */
  readonly stripeBilling: boolean;
  /** Void action: starts the tour. Absent for someone the first conversation is off for. */
  readonly onShowAround?: () => void;
  /** Void action: opens the feedback dialog. */
  readonly onFeedback: () => void;
  /** Present while the email is unverified: the top "Verify Email" row. */
  readonly verifyEmail: { readonly onVerify: () => void } | null;
  readonly detailsRef?: Ref<HTMLDetailsElement> | undefined;
  /** The account is open: the avatar carries the spine's active ring. */
  readonly active?: boolean;
  /**
   * The phone drawer's footer: the same menu behind the avatar and the viewer's name, opening
   * upwards instead of beside the spine.
   */
  readonly drawer?: boolean;
};

/**
 * The avatar at the foot of the rail and its menu (C-Shell-AccountMenu): who is signed in, the
 * credits card, the account's pages, feedback, the theme, the text size and log out.
 */
export function renderAvatarMenu(props: AvatarMenuRenderProps): ReactNode {
  const {
    name,
    email,
    image,
    open,
    onToggle,
    onPick,
    theme,
    textSize,
    onSignOut,
    signingOut,
    credits,
    canBuyCredits,
    stripeBilling,
    onShowAround,
    onFeedback,
    verifyEmail,
    detailsRef,
    active = false,
    drawer = false,
  } = props;
  return (
    <details
      ref={detailsRef}
      className={drawer ? 'relative min-w-0' : 'relative'}
      open={open}
      onToggle={(event: SyntheticEvent<HTMLDetailsElement>) => onToggle(event.currentTarget.open)}
    >
      {drawer ? (
        <summary className={drawerAccountSummaryClass(active)} aria-label="Account menu">
          {renderAvatar({ name: name ?? '', src: image ?? undefined, size: 'md' })}
          {name === null ? null : <span className="min-w-0 truncate">{name}</span>}
        </summary>
      ) : (
        <summary className={avatarSummaryClass(active)} aria-label="Account menu">
          {renderAvatar({ name: name ?? '', src: image ?? undefined, size: 'md' })}
          {renderRailTooltip('Account')}
        </summary>
      )}
      <ul className={drawer ? drawerMenuClass('left') : accountMenuClass} aria-label="Account">
        {name === null ? null : (
          <li className={accountHeadClass} data-account-name="">
            <span className={accountNameClass}>{name}</span>
            {email === null ? null : <span className={accountEmailClass}>{email}</span>}
          </li>
        )}
        {verifyEmail === null ? null : (
          <li>
            <button type="button" className={accountItemClass} onClick={verifyEmail.onVerify}>
              <span>Verify Email</span>
              <span className={accountBadgeClass}>Unverified</span>
            </button>
          </li>
        )}
        {credits === null ? null : (
          <li className={creditsCardClass} data-credits-card="">
            <div className={creditsHeadClass}>
              <span className="font-medium uppercase tracking-wide">Credits</span>
              {credits.plan === null ? null : <span>{credits.plan}</span>}
            </div>
            <div className={creditsFigureClass}>{countOf(credits.total)} credits</div>
            {credits.nextGrant === null ? null : (
              <span className={creditsNoteClass}>
                {countOf(credits.nextGrant.amount)} more on {credits.nextGrant.on}
              </span>
            )}
            {credits.billedTo === null ? null : <span className={creditsNoteClass}>Billed to {credits.billedTo}</span>}
            {canBuyCredits && credits.billedTo === null ? (
              <Link href={USAGE_PATH} prefetch={true} className={creditsBuyClass} onClick={onPick}>
                Buy credits
              </Link>
            ) : null}
          </li>
        )}
        <li>
          <Link href={ACCOUNT_PROFILE_PATH} prefetch={true} className={accountItemClass} onClick={onPick}>
            Account
          </Link>
        </li>
        <li>
          <Link href={PERSONALIZATION_PATH} prefetch={true} className={accountItemClass} onClick={onPick}>
            Personalization
          </Link>
        </li>
        <li>
          <Link href={USAGE_PATH} prefetch={true} className={accountItemClass} onClick={onPick}>
            Usage
          </Link>
        </li>
        {credits === null || credits.billedTo !== null || !stripeBilling ? null : (
          <li>
            <Link href={BILLING_PATH} prefetch={true} className={accountItemClass} onClick={onPick}>
              {credits.plan === null ? 'Billing' : `Billing (${credits.plan})`}
            </Link>
          </li>
        )}
        <li>
          <Link href={SETTINGS_PATH} prefetch={true} className={accountItemClass} onClick={onPick} onNavigate={props.onSettings}>
            Settings
          </Link>
        </li>
        {onShowAround === undefined ? null : (
          <li>
            <button
              type="button"
              className={accountItemClass}
              onClick={() => {
                onPick();
                onShowAround();
              }}
            >
              Show me around
            </button>
          </li>
        )}
        <li>
          <button
            type="button"
            className={accountItemClass}
            onClick={() => {
              onPick();
              onFeedback();
            }}
          >
            Feedback
          </button>
        </li>
        <li>{theme}</li>
        <li>{textSize}</li>
        <li>
          <button type="button" className={accountItemClass} onClick={onSignOut} disabled={signingOut}>
            Log out
          </button>
        </li>
      </ul>
    </details>
  );
}
