'use client';

import useSWR from 'swr';
import { useCapacitor } from '@/hooks/useCapacitor';
import { isBillingEnabled } from '@/lib/deployment-mode';
import { isNativePluginAvailable } from '@/lib/capacitor-bridge';
import { PAGESPACE_STORE_PLUGIN } from '@/lib/iap/apple-store-core';
import { ME, profileFrom } from '@/imago/ui/frame/avatar-menu/profile';
import { resolveBillingChannel, type BillingChannel } from '@/lib/billing/billing-visibility';

export { resolveBillingChannel, type BillingChannel } from '@/lib/billing/billing-visibility';

/**
 * Mirror of apps/web's `BillingVisibility` (same fields, same meaning).
 */
export interface BillingVisibility {
  /** Whether STRIPE billing UI should be shown — true only on the `'stripe'` channel. */
  showBilling: boolean;
  /** Whether Stripe billing UI should be hidden (true on iOS); drives redirects. */
  hideBilling: boolean;
  /** Whether platform detection is complete (for SSR hydration safety) */
  isReady: boolean;
  /** Which store may sell here. */
  channel: BillingChannel;
  /**
   * Whether surfaces that can sell on either store may show a purchase CTA: false for an AI agent
   * account, which is billed through its owner. Its `channel` stays, so the app still syncs, restores
   * and manages what the App Store already sold.
   */
  showPurchases: boolean;
}

/**
 * Billing UI visibility for Imago, the same rules as apps/web's hook:
 *
 * - Web/Android (cloud): `channel: 'stripe'`, `showBilling: true`.
 * - iOS app with the PageSpaceStore plugin: `channel: 'apple'` — Stripe stays
 *   hidden (`showBilling: false`), In-App Purchase surfaces show
 *   (`showPurchases: true`). App Store guideline 3.1.1.
 * - iOS binaries without the plugin and non-cloud deployments (on-prem, tenant):
 *   `channel: 'none'`, nothing purchasable.
 */
export function useBillingVisibility(): BillingVisibility {
  const { isIOS, isReady, capabilities } = useCapacitor();
  const { data: me } = useSWR<unknown>(ME);

  // Non-cloud (on-prem, tenant): always hide billing, immediately ready
  if (!isBillingEnabled()) {
    return { showBilling: false, hideBilling: true, isReady: true, channel: 'none', showPurchases: false };
  }

  // The capability says the platform can; the plugin check says this binary does.
  // Only consulted once ready, so the first (server-matching) render never reads window.
  const storeKitAvailable = isReady && capabilities.storeKit && isNativePluginAvailable(PAGESPACE_STORE_PLUGIN);
  const channel = resolveBillingChannel({ billingEnabled: true, isReady, isIOS, storeKitAvailable });

  return {
    /**
     * False until platform detection finishes, not true: this gates purchase
     * surfaces, and the unsafe direction is showing one we later retract.
     */
    showBilling: channel === 'stripe',
    /**
     * Deliberately NOT the negation of `showBilling`: this drives redirects, and
     * redirecting before detection completes would bounce web users off their
     * own billing pages.
     */
    hideBilling: isReady && isIOS,
    isReady,
    channel,
    showPurchases: channel !== 'none' && profileFrom(me).agent === null,
  };
}
