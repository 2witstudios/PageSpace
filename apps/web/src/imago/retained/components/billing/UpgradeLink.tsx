'use client';

import type { ReactNode } from 'react';
import Link from '@/imago/retained-adapters/link';
import { useBillingVisibility, type BillingChannel } from '@/imago/retained/hooks/useBillingVisibility';

interface UpgradeLinkProps {
  href: string;
  /** Link text where purchases are allowed. */
  children: ReactNode;
  /** Plain text where they are not (no store may sell here, Guideline 3.1.1) — never a call to action. */
  fallback: ReactNode;
  className?: string;
}

/** The in-app plan page — the one purchase page that also sells on the Apple channel — by classic's and Imago's address. */
const PLAN_PAGES: ReadonlySet<string> = new Set(['/settings/plan', '/account/plan']);

/**
 * Whether an upgrade link to `href` may render on `channel`. Pure.
 *
 * Stripe: any purchase page. Apple (iOS with StoreKit): only the plan page,
 * which sells through In-App Purchase — never a Stripe page like
 * /settings/billing. None: nothing.
 */
export function upgradeLinkAllowed(channel: BillingChannel | undefined, showBilling: boolean, href: string): boolean {
  if (showBilling) return true;
  if (channel !== 'apple') return false;
  return PLAN_PAGES.has(href.split(/[?#]/)[0] ?? '');
}

/**
 * An inline link to a purchase page that degrades to plain text wherever it may
 * not sell. Follows the billing channel, so it also renders the fallback until
 * platform detection finishes rather than flashing a link on iOS.
 */
export function UpgradeLink({ href, children, fallback, className }: UpgradeLinkProps) {
  const { showBilling, showPurchases, channel } = useBillingVisibility();
  if (!showPurchases || !upgradeLinkAllowed(channel, showBilling, href)) return <>{fallback}</>;
  return (
    <Link href={href} className={className}>
      {children}
    </Link>
  );
}
