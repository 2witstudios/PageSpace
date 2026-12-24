'use client';

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { MarketingLink } from '@/components/ui/MarketingLink';
import { useBillingVisibility } from '@/imago/retained/hooks/useBillingVisibility';
import { useAppleProducts } from '@/hooks/useAppleProducts';
import { includedCreditsPhraseForCents } from '@/imago/retained/lib/subscription/credits';
import type { PlanDefinition } from '@/imago/retained/lib/subscription/plans';
import {
  APPLE_STANDARD_EULA_URL,
  MANAGED_ON_WEB_TEXT,
  ORG_PLAN_MANAGED_TEXT,
  appleAutoRenewDisclosure,
  applePlanAction,
  formatAppleProductPrice,
  purchaseResultMessage,
  type BillingProvider,
} from '@/lib/iap/apple-store-core';

interface ApplePlanPanelProps {
  /** The Pro plan definition (credit figures already patched from the server). */
  plan: PlanDefinition;
  subscriptionTier: string;
  billingProvider: BillingProvider | undefined;
  /** Called after the server confirmed a purchase or restore changed something. */
  onChanged: () => void | Promise<void>;
}

type Busy = 'subscribe' | 'restore' | 'manage' | null;
type Notice = { tone: 'success' | 'info' | 'error'; text: string } | null;

const errorText = (err: unknown, fallback: string): string =>
  err instanceof Error && err.message ? err.message : fallback;

/**
 * Imago's plan page on the Apple billing channel (the iOS app with StoreKit), the same
 * rules as classic's ApplePlanPanel: the Pro subscription at StoreKit's localized price,
 * sold through In-App Purchase, with Restore Purchases, Manage Subscription, the
 * auto-renewal disclosure, and the Terms of Use and Privacy Policy links App Review
 * requires (3.1.2).
 *
 * Never renders a Stripe control, a web price, or a link off the App Store (3.1.1).
 */
export function ApplePlanPanel({ plan, subscriptionTier, billingProvider, onChanged }: ApplePlanPanelProps) {
  const { pro, isLoading, isError } = useAppleProducts(true);
  const [busy, setBusy] = useState<Busy>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const action = applePlanAction({ subscriptionTier, billingProvider });
  const { showPurchases } = useBillingVisibility();
  // An AI agent account is sold nothing, but can still restore, or cancel, what Apple already sold.
  const refusesAgent = action === 'subscribe' && !showPurchases;
  const inAppStore = action === 'subscribe' || action === 'manage';
  const sellsHere = inAppStore && !refusesAgent;

  const subscribe = async () => {
    if (!pro) return;
    setBusy('subscribe');
    setNotice(null);
    try {
      const { purchaseAppleProduct } = await import('@/lib/iap/apple-store');
      const result = await purchaseAppleProduct(pro.productId);
      setNotice(purchaseResultMessage(result));
      if (result.status === 'success') await onChanged();
    } catch (err) {
      setNotice({ tone: 'error', text: errorText(err, 'The purchase could not start. Please try again.') });
    } finally {
      setBusy(null);
    }
  };

  const restore = async () => {
    setBusy('restore');
    setNotice(null);
    try {
      const { restoreApplePurchases } = await import('@/lib/iap/apple-store');
      const summary = await restoreApplePurchases();
      if (summary.applied > 0) {
        setNotice({ tone: 'success', text: 'Purchases restored.' });
        await onChanged();
      } else if (summary.refused > 0) {
        setNotice({ tone: 'error', text: 'These App Store purchases belong to a different PageSpace account.' });
      } else if (summary.failed > 0) {
        setNotice({ tone: 'error', text: "We couldn't restore your purchases right now. Please try again." });
      } else {
        setNotice({ tone: 'info', text: 'No purchases to restore.' });
      }
    } catch (err) {
      setNotice({ tone: 'error', text: errorText(err, 'Restore failed. Please try again.') });
    } finally {
      setBusy(null);
    }
  };

  const manage = async () => {
    setBusy('manage');
    try {
      const { manageAppleSubscriptions } = await import('@/lib/iap/apple-store');
      await manageAppleSubscriptions();
    } catch (err) {
      setNotice({ tone: 'error', text: errorText(err, 'Could not open subscription settings.') });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-4" data-testid="apple-plan-panel">
      {notice && (
        <Alert variant={notice.tone === 'error' ? 'destructive' : 'default'}>
          <AlertDescription>{notice.text}</AlertDescription>
        </Alert>
      )}

      <div className={['flex flex-col rounded-xl border border-border p-5', action === 'manage' ? 'bg-primary/5' : ''].join(' ')}>
        <div className="flex min-h-[22px] items-center justify-between gap-2">
          <span className="text-[15px] font-semibold">{pro?.displayName || plan.displayName}</span>
          {action === 'manage' && (
            <span className="rounded-full bg-foreground px-2 py-0.5 text-[11px] font-semibold text-background">
              Current Plan
            </span>
          )}
        </div>
        {sellsHere && (
          <div className="mt-3" data-testid="apple-plan-price">
            {pro ? (
              <span className="text-3xl font-bold tracking-tight">{formatAppleProductPrice(pro)}</span>
            ) : isLoading ? (
              <Skeleton className="h-8 w-32" />
            ) : (
              <span className="text-sm text-muted-foreground">
                {isError ? 'The App Store is unavailable right now.' : 'Not available in your region.'}
              </span>
            )}
          </div>
        )}
        <p className="mb-3 mt-1 text-xs leading-relaxed text-muted-foreground">{plan.description}</p>
        <dl className="mb-5 flex flex-col gap-1.5 text-sm">
          <div className="flex justify-between gap-2">
            <dt className="text-muted-foreground">Included</dt>
            <dd className="text-right font-medium">{includedCreditsPhraseForCents(plan.id, plan.limits.monthlyCreditsCents)}</dd>
          </div>
        </dl>

        <div className="flex flex-col gap-2">
          {refusesAgent && (
            <p className="text-center text-sm text-muted-foreground">An AI agent account is billed through its owner, so it cannot subscribe.</p>
          )}
          {action === 'subscribe' && !refusesAgent && (
            <Button className="w-full" onClick={subscribe} disabled={!pro || busy !== null}>
              {busy === 'subscribe' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Subscribe
            </Button>
          )}
          {action === 'manage' && (
            <Button className="w-full" variant="outline" onClick={manage} disabled={busy !== null}>
              {busy === 'manage' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Manage Subscription
            </Button>
          )}
          {action === 'managed-on-web' && <p className="text-center text-sm text-muted-foreground">{MANAGED_ON_WEB_TEXT}</p>}
          {action === 'managed-by-org' && <p className="text-center text-sm text-muted-foreground">{ORG_PLAN_MANAGED_TEXT}</p>}
          {action === 'included' && (
            <p className="text-center text-sm text-muted-foreground">Your account already includes {plan.displayName}.</p>
          )}
          {inAppStore && (
            <Button className="w-full" variant="ghost" onClick={restore} disabled={busy !== null}>
              {busy === 'restore' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Restore Purchases
            </Button>
          )}
        </div>

        {sellsHere && (
          <p className="mt-3 text-xs text-muted-foreground" data-testid="apple-auto-renew-disclosure">
            {appleAutoRenewDisclosure(pro?.subscriptionPeriod)}
          </p>
        )}
        <p className="mt-3 text-xs text-muted-foreground">
          <MarketingLink href={APPLE_STANDARD_EULA_URL} className="text-accent-deep hover:underline">Terms of Use</MarketingLink>
          {' · '}
          <MarketingLink href="/privacy" className="text-accent-deep hover:underline">Privacy Policy</MarketingLink>
        </p>
      </div>

      {action !== 'managed-by-org' && <p className="text-center text-xs text-muted-foreground">{ORG_PLAN_MANAGED_TEXT}</p>}
    </div>
  );
}
