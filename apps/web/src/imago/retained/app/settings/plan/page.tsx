'use client';

import { useState, useEffect, useRef, useMemo } from 'react';
import { useRouter, useSearchParams } from '@/imago/retained-adapters/navigation';
import { useSWRConfig } from 'swr';
import { useTheme } from '@/imago/retained-adapters/theme';
import { Button } from '@/imago/retained/components/ui/button';
import { Alert, AlertDescription } from '@/imago/retained/components/ui/alert';
import { XCircle, Loader2 } from 'lucide-react';
import { fetchWithAuth, post, getCachedCSRFToken } from '@/imago/retained/lib/auth/auth-fetch';
import { StripeProvider } from '@/imago/retained/components/billing/StripeProvider';
import { EmbeddedCheckoutForm } from '@/imago/retained/components/billing/EmbeddedCheckoutForm';
import { PlanChangeConfirmation } from '@/imago/retained/components/billing/PlanChangeConfirmation';
import { BillingGuard } from '@/imago/retained/components/billing/BillingGuard';
import { ApplePlanPanel } from '@/imago/retained/components/billing/ApplePlanPanel';
import { useBillingVisibility } from '@/imago/retained/hooks/useBillingVisibility';
import { PromoCodeInput, type AppliedPromo } from '@/imago/retained/components/billing/PromoCodeInput';
import Link from '@/imago/retained-adapters/link';
import { documentAllowsPaymentElement, paymentRouteFor } from '@/imago/retained/lib/orgs/payment-routes';
import { useCreditBalance } from '@/imago/retained/hooks/useCreditBalance';
import { getPlan, getTierFromPriceId, withCreditOverrides, type SubscriptionTier, type PlanDefinition } from '@/imago/retained/lib/subscription/plans';
import {
  APPLE_BILLING_CHANGED_EVENT,
  MANAGED_IN_APP_STORE_DETAIL,
  MANAGED_IN_APP_STORE_TITLE,
  type BillingProvider,
} from '@/imago/retained/lib/iap/apple-store-core';
import {
  CREDIT_PACK_LIST,
  centsFromCredits,
  creditsCellPhrase,
  formatCreditCount,
  formatDollars,
  creditPackPriceCents,
  includedCreditsPhraseForCents,
  topUpRatePhrase,
} from '@/imago/retained/lib/subscription/credits';
import {
  SettingsGroup,
  SettingsRow,
  SettingsScreen,
  SettingsSection,
} from '@/imago/ui/settings/settings-screen/settings-screen';

interface ApplyPromoResponse {
  success: boolean;
  subscriptionId: string;
  clientSecret?: string;
}

interface SubscriptionData {
  subscriptionTier: SubscriptionTier;
  subscription?: {
    status: string;
    currentPeriodStart: string;
    currentPeriodEnd: string;
    cancelAtPeriodEnd: boolean;
    scheduledPriceId?: string | null;
    scheduledChangeDate?: string | null;
  };
  /**
   * MON-2 / D-OW-17: the server's included-credit figure per tier, in whole cents. Patched onto
   * the columns (withCreditOverrides) so the page follows the server if that figure ever depends
   * on something only the server knows.
   */
  planCredits?: Partial<Record<SubscriptionTier, number>>;
  /** Who sells the current paid personal plan: Stripe (web), Apple (In-App Purchase), or neither. */
  billingProvider?: BillingProvider;
}

type PromoCheck = Partial<Omit<AppliedPromo, 'code'>> & { valid: boolean; error?: string };

function PlanPageContent() {
  const { mutate: mutate } = useSWRConfig();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { resolvedTheme } = useTheme();
  // The iOS app with StoreKit sells through In-App Purchase only: never Stripe, never a web price.
  const { channel } = useBillingVisibility();
  const isAppleChannel = channel === 'apple';
  const [subscriptionData, setSubscriptionData] = useState<SubscriptionData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Checkout state
  const [checkoutPlan, setCheckoutPlan] = useState<PlanDefinition | null>(null);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [subscriptionId, setSubscriptionId] = useState<string | null>(null);
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const [appliedPromo, setAppliedPromo] = useState<AppliedPromo | null>(null);
  const [applyingPromo, setApplyingPromo] = useState(false);
  // Promo entered in the page header; applied to the subscription when Pro checkout starts.
  const [pendingPromo, setPendingPromo] = useState<AppliedPromo | null>(null);
  // It came in the address (resumeUpgrade), so the header's own field does not know about it.
  const [promoFromAddress, setPromoFromAddress] = useState(false);
  const { balance } = useCreditBalance();

  // Plan change dialog state
  const [changePlanDialog, setChangePlanDialog] = useState(false);
  const [targetPlan, setTargetPlan] = useState<PlanDefinition | null>(null);

  // Schedule cancellation
  const [cancellingSchedule, setCancellingSchedule] = useState(false);

  // Ref to track subscriptionId for cleanup (avoids stale closure)
  const subscriptionIdRef = useRef<string | null>(null);
  const confirmingCheckout = useRef(false);

  // Stable reference: a fresh object here on every render makes <Elements> keep
  // re-syncing with Stripe.js, which can loop with its hidden-frame lifecycle
  const stripeElementsOptions = useMemo(() => (
    clientSecret
      ? {
          clientSecret,
          appearance: {
            theme: (resolvedTheme === 'dark' ? 'night' : 'stripe') as 'night' | 'stripe',
            variables: {
              colorPrimary: resolvedTheme === 'dark' ? '#818cf8' : '#0F172A',
            },
          },
        }
      : undefined
  ), [clientSecret, resolvedTheme]);

  const checkout = searchParams.get('checkout');
  const pending = checkout === 'pending' || (checkout === null && searchParams.get('success') === 'true');
  const failed = checkout === 'failed';
  const canceled = searchParams.get('canceled');

  useEffect(() => {
    fetchSubscriptionData();
  }, []);

  // An App Store transaction confirmed in the background (Ask to Buy approval, renewal,
  // refund) changes the plan this page shows: refetch it in place.
  useEffect(() => {
    const refresh = () => void fetchSubscriptionData({ quiet: true });
    window.addEventListener(APPLE_BILLING_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(APPLE_BILLING_CHANGED_EVENT, refresh);
  }, []);

  // Clear URL params after showing alerts
  useEffect(() => {
    if (pending || failed || canceled) {
      const timer = setTimeout(() => {
        router.replace('/settings/plan');
      }, 5000);
      return () => clearTimeout(timer);
    }
  }, [pending, failed, canceled, router]);

  // Keep ref in sync with subscriptionId state
  useEffect(() => {
    subscriptionIdRef.current = subscriptionId;
  }, [subscriptionId]);

  // Cleanup incomplete subscription on unmount (client-side navigation)
  useEffect(() => {
    return () => {
      if (subscriptionIdRef.current && !confirmingCheckout.current) {
        post('/api/stripe/cancel-checkout', {
          subscriptionId: subscriptionIdRef.current,
        }).catch((err) => console.error('Checkout cleanup failed:', err));
      }
    };
  }, []);

  // Cleanup incomplete subscription on browser/tab close
  useEffect(() => {
    const handleBeforeUnload = () => {
      if (!subscriptionIdRef.current || confirmingCheckout.current) return;

      // Reuse the already-fetched in-memory CSRF token (there's no time to await a fresh one here)
      const csrfToken = getCachedCSRFToken();

      // Use fetch with keepalive - continues after page unloads
      fetch('/api/stripe/cancel-checkout', {
        method: 'POST',
        keepalive: true,
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...(csrfToken && { 'X-CSRF-Token': csrfToken }),
        },
        body: JSON.stringify({ subscriptionId: subscriptionIdRef.current }),
      });
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  const fetchSubscriptionData = async ({ quiet = false }: { quiet?: boolean } = {}) => {
    try {
      // A background refresh leaves the loading state and any error on screen alone.
      if (!quiet) {
        setLoading(true);
        setError(null);
      }
      const res = await fetchWithAuth('/api/subscriptions/status');
      if (!res.ok) throw new Error('Failed to fetch subscription data');
      const data = await res.json();
      setSubscriptionData(data);
    } catch (err) {
      // A background refresh keeps what is on screen rather than replacing it with an error.
      if (!quiet) setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      if (!quiet) setLoading(false);
    }
  };

  const handlePlanSelect = async (targetTier: SubscriptionTier) => {
    if (!subscriptionData) return;
    // Stripe never sells on the Apple channel, nor changes a plan the App Store sold.
    if (isAppleChannel || subscriptionData.billingProvider === 'apple') return;

    const target = getPlan(targetTier);
    const currentTier = subscriptionData.subscriptionTier;

    // If currently on free and selecting a paid plan, start checkout
    if (currentTier === 'free' && targetTier !== 'free') {
      // The card form only loads on a document served without COEP, and moving here inside Imago
      // keeps the previous page's: load this page afresh, which starts the checkout (below).
      if (!documentAllowsPaymentElement()) {
        window.location.assign(paymentRouteFor({ kind: 'upgrade', promoCode: pendingPromo?.code }));
        return;
      }
      await startCheckout(target, pendingPromo);
      return;
    }

    // If on a paid plan, show change confirmation dialog
    if (currentTier !== 'free' && targetTier !== currentTier) {
      setTargetPlan(target);
      setChangePlanDialog(true);
      return;
    }
  };

  const startCheckout = async (plan: PlanDefinition, promo: AppliedPromo | null) => {
    if (!plan.stripePriceId) {
      setError('This plan is not available for purchase');
      return;
    }

    confirmingCheckout.current = false;
    setCheckoutLoading(true);
    setError(null);

    try {
      // Ensure customer exists
      await post('/api/stripe/customer', {});

      // Create subscription and get client secret
      const result = await post<{ clientSecret: string; subscriptionId: string }>(
        '/api/stripe/create-subscription',
        { priceId: plan.stripePriceId }
      );

      if (result.clientSecret && result.subscriptionId) {
        let checkoutSecret = result.clientSecret;
        let checkoutSubscriptionId = result.subscriptionId;
        if (promo && plan.id === 'pro') {
          // Apply the header promo by recreating the incomplete subscription with it, the same
          // path the checkout form's own promo field takes.
          const applied = await post<ApplyPromoResponse>('/api/stripe/apply-promo', {
            subscriptionId: checkoutSubscriptionId,
            promotionCodeId: promo.promotionCodeId,
          });
          checkoutSubscriptionId = applied.subscriptionId;
          if (applied.clientSecret) checkoutSecret = applied.clientSecret;
          setAppliedPromo(promo);
        }
        setCheckoutPlan(plan);
        setClientSecret(checkoutSecret);
        setSubscriptionId(checkoutSubscriptionId);
      } else {
        setError('Failed to initialize checkout');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start checkout');
    } finally {
      setCheckoutLoading(false);
    }
  };

  // Arrived by the full load above: start the checkout that was asked for, once.
  const upgradeStarted = useRef(false);
  const resumeUpgrade = async (promoCode: string | null) => {
    const plan = getPlan('pro');
    if (promoCode === null) return startCheckout(plan, null);
    setCheckoutLoading(true);
    // The code came in the address, so ask again what it is worth. One that fails stops here:
    // never start a checkout at a price the person did not choose.
    const { valid, error: refusal, promotionCodeId, coupon, discount } = await post<PromoCheck>(
      '/api/stripe/validate-promo-code',
      { code: promoCode, priceId: plan.stripePriceId },
    ).catch((): PromoCheck => ({ valid: false, error: 'Failed to validate promotion code' }));
    if (valid && promotionCodeId && coupon && discount) {
      const promo = { code: promoCode, promotionCodeId, coupon, discount };
      setPendingPromo(promo);
      setPromoFromAddress(true);
      return startCheckout(plan, promo);
    }
    setCheckoutLoading(false);
    setError(refusal || 'Invalid promotion code');
  };

  useEffect(() => {
    if (upgradeStarted.current || !subscriptionData || searchParams.get('upgrade') !== 'pro') return;
    upgradeStarted.current = true;
    router.replace('/settings/plan');
    if (isAppleChannel || subscriptionData.billingProvider === 'apple' || subscriptionData.subscriptionTier !== 'free') return;
    void resumeUpgrade(searchParams.get('promo'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subscriptionData, searchParams, isAppleChannel]);

  const handleCheckoutSuccess = async () => {
    subscriptionIdRef.current = null;
    // Clear checkout UI
    setCheckoutPlan(null);
    setClientSecret(null);
    setSubscriptionId(null);
    setAppliedPromo(null);

    // Show loading state while webhook processes
    setLoading(true);

    // Brief delay for webhook to process
    await new Promise(r => setTimeout(r, 2000));

    // Refetch in place rather than reloading the document. A hard navigation to a
    // path outside /dashboard is cancelled and punted to Safari by the iOS shell,
    // blanking the WebView (see lib/navigation/app-navigator.ts); router.replace is
    // pushState and never reaches that policy check.
    //
    // The document reload this replaces refreshed the navbar as well as this page,
    // so the SWR caches it used to blow away must be invalidated by hand — the tier
    // label in UserDropdown (/api/subscriptions/status, a 5-minute refreshInterval)
    // and the credit balance (/api/credits, no polling at all) would otherwise show
    // the pre-checkout plan for minutes after a successful upgrade.
    router.replace('/settings/plan?checkout=pending');
    router.refresh();
    try {
      await Promise.all([
        fetchSubscriptionData(),
        mutate('/api/subscriptions/status'),
        mutate('/api/credits'),
      ]);
    } catch (err) {
      // The checkout itself already succeeded; a failed revalidation only means
      // stale display data, so it must not reject out of here as an unhandled
      // rejection. The SWR keys recover on their next poll or focus.
      console.error('Post-checkout cache refresh failed', err);
    }
  };

  const handleCheckoutCancel = () => {
    // Capture subscriptionId before clearing
    const currentSubscriptionId = subscriptionId;

    // Clear UI immediately
    setCheckoutPlan(null);
    setClientSecret(null);
    setSubscriptionId(null);
    setAppliedPromo(null);

    // Cleanup Stripe resources (fire-and-forget)
    if (currentSubscriptionId) {
      post('/api/stripe/cancel-checkout', {
        subscriptionId: currentSubscriptionId,
      }).catch((err) => console.error('Checkout cleanup failed:', err));
    }
  };

  // Handle subscription recreation (when promo code is applied)
  const handleSubscriptionRecreated = (newSubscriptionId: string, newClientSecret: string) => {
    setSubscriptionId(newSubscriptionId);
    setClientSecret(newClientSecret);
  };

  const handlePlanChangeSuccess = () => {
    setChangePlanDialog(false);
    setTargetPlan(null);
    fetchSubscriptionData();
  };

  const handleCancelSchedule = async () => {
    setCancellingSchedule(true);
    try {
      const result = await post<{ success?: boolean; error?: string }>('/api/stripe/cancel-schedule', {});
      if (result.success) {
        await fetchSubscriptionData();
      } else {
        setError(result.error || 'Failed to cancel pending plan change');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel pending plan change');
    } finally {
      setCancellingSchedule(false);
    }
  };


  if (loading) {
    return (
      <SettingsScreen title="Plan">
        <div className="flex min-h-64 items-center justify-center text-muted-foreground">
          <div className="text-center">
            <Loader2 className="mx-auto mb-4 h-8 w-8 animate-spin" />
            <p>Loading plan information...</p>
          </div>
        </div>
      </SettingsScreen>
    );
  }

  const currentTier: SubscriptionTier = subscriptionData?.subscriptionTier ?? 'free';
  const currentPlan = getPlan(currentTier);
  const scheduledTier = subscriptionData?.subscription?.scheduledPriceId
    ? getTierFromPriceId(subscriptionData.subscription.scheduledPriceId)
    : null;
  // Web, but bought through the App Store: Stripe must not sell, change or cancel it here.
  const managedInAppStore = !isAppleChannel && subscriptionData?.billingProvider === 'apple';
  // Free and Pro are the personal columns. Business is an organization plan, bought from an org.
  const tierColumns: PlanDefinition[] = withCreditOverrides([getPlan('free'), getPlan('pro')], subscriptionData?.planCredits);
  const columnOf = (tier: SubscriptionTier): PlanDefinition => tierColumns.find((plan) => plan.id === tier) ?? getPlan(tier);
  const allowanceCents = balance?.monthly.allowance ?? columnOf(currentTier).limits.monthlyCreditsCents;
  const renewsOn = balance?.monthly.periodEnd
    ? new Date(balance.monthly.periodEnd).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    : null;
  const lede = `You're on ${currentPlan.name} · ${includedCreditsPhraseForCents(currentTier, allowanceCents)}${
    renewsOn ? ` · renews ${renewsOn}` : ''
  }`;

  const proPriceId = getPlan('pro').stripePriceId ?? '';

  const packCredits = CREDIT_PACK_LIST.map((pack) => formatCreditCount(centsFromCredits(pack.credits)));
  const packPrices = CREDIT_PACK_LIST.map((pack) => formatDollars(creditPackPriceCents(pack)));
  const joinOr = (items: string[]): string =>
    items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;

  const featureRows = [
    { label: 'Credits', values: tierColumns.map((p) => creditsCellPhrase(p.id, p.limits.monthlyCreditsCents)) },
    { label: 'AI models', values: tierColumns.map((p) => (p.limits.proModels ? 'Standard + Pro' : 'Standard')) },
    // The iOS app never shows a web price (App Store guideline 3.1.1).
    { label: 'Buy more credits', values: tierColumns.map(() => (isAppleChannel ? 'Anytime' : topUpRatePhrase())) },
    { label: 'Storage', values: tierColumns.map((p) => p.limits.storage.formatted) },
    { label: 'Max File Size', values: tierColumns.map((p) => p.limits.maxFileSize.formatted) },
  ];

  const columnCta = (plan: PlanDefinition) => {
    if (managedInAppStore) {
      return plan.id === currentTier ? <p className="text-center text-sm text-muted-foreground">{MANAGED_IN_APP_STORE_TITLE}</p> : null;
    }
    if (plan.id === 'free') {
      return currentTier === 'free' ? null : (
        <Button variant="outline" className="w-full" onClick={() => handlePlanSelect('free')} disabled={cancellingSchedule}>
          Downgrade to Free Plan
        </Button>
      );
    }
    if (currentTier === 'pro') {
      return (
        <Button variant="outline" className="w-full" onClick={() => router.push('/settings/billing')}>
          Manage Billing
        </Button>
      );
    }
    if (currentTier === 'free') {
      return (
        <Button className="w-full" onClick={() => handlePlanSelect('pro')} disabled={checkoutLoading}>
          Upgrade to Pro
        </Button>
      );
    }
    return null;
  };

  const promoField = (
    <div role="group" aria-label="Promo code" className="w-72">
      {promoFromAddress && pendingPromo ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-1 text-sm">
          <span><span className="font-medium">{pendingPromo.code}</span> · {pendingPromo.discount.savingsFormatted} off</span>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Remove promotion code"
            disabled={checkoutPlan !== null}
            onClick={() => { setPendingPromo(null); setPromoFromAddress(false); }}
          >
            <XCircle className="size-4" aria-hidden />
          </Button>
        </div>
      ) : (
        <PromoCodeInput
          priceId={proPriceId}
          onPromoApplied={setPendingPromo}
          disabled={!proPriceId || checkoutPlan !== null}
        />
      )}
    </div>
  );

  return (
    <SettingsScreen title="Plan" lede={lede} actions={managedInAppStore || isAppleChannel ? undefined : promoField}>
        {pending && (
          <Alert>
            <AlertDescription>Check your current plan below. A plan change appears after payment is confirmed.</AlertDescription>
          </Alert>
        )}

        {failed && (
          <Alert variant="destructive">
            <XCircle className="h-4 w-4" />
            <AlertDescription>Payment wasn’t confirmed. Check your current plan before trying again.</AlertDescription>
          </Alert>
        )}

        {canceled && (
          <Alert variant="destructive">
            <XCircle className="h-4 w-4" />
            <AlertDescription>
              Subscription change was canceled. You can try again anytime.
            </AlertDescription>
          </Alert>
        )}

        {error && (
          <Alert variant="destructive">
            <XCircle className="h-4 w-4" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {managedInAppStore && (
          <Alert data-testid="managed-in-app-store">
            <AlertDescription>
              <span className="font-medium">{MANAGED_IN_APP_STORE_TITLE}.</span> {MANAGED_IN_APP_STORE_DETAIL}
            </AlertDescription>
          </Alert>
        )}

        {checkoutLoading && (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="mr-2 h-6 w-6 animate-spin" />
            <span>Preparing checkout...</span>
          </div>
        )}

        {/* Only once the status is known: an unknown status must never offer Subscribe to
            someone who may already pay on the web (that would bill one plan twice). */}
        {isAppleChannel && subscriptionData && (
          <ApplePlanPanel
            plan={columnOf('pro')}
            subscriptionTier={subscriptionData.subscriptionTier}
            billingProvider={subscriptionData.billingProvider}
            onChanged={fetchSubscriptionData}
          />
        )}

        {!isAppleChannel && checkoutPlan && clientSecret && subscriptionId && (
          <SettingsSection title="Complete your subscription">
            <div className="relative">
              {applyingPromo && (
                <div className="absolute inset-0 z-10 flex items-center justify-center rounded-lg bg-background/80 backdrop-blur-sm">
                  <div className="text-center">
                    <Loader2 className="mx-auto mb-2 h-8 w-8 animate-spin" />
                    <p className="text-sm font-medium">Applying promo code...</p>
                  </div>
                </div>
              )}
              <StripeProvider key={clientSecret} options={stripeElementsOptions}>
                <EmbeddedCheckoutForm
                  plan={checkoutPlan}
                  subscriptionId={subscriptionId}
                  appliedPromo={appliedPromo}
                  onPromoApplied={setAppliedPromo}
                  onApplyingPromoChange={setApplyingPromo}
                  onConfirmingChange={(confirming) => { confirmingCheckout.current = confirming; }}
                  onSuccess={handleCheckoutSuccess}
                  onCancel={handleCheckoutCancel}
                  onSubscriptionRecreated={handleSubscriptionRecreated}
                />
              </StripeProvider>
            </div>
          </SettingsSection>
        )}

        {!checkoutPlan && (
          <div className="flex flex-col gap-6">
            {!isAppleChannel && (
            <div className="grid grid-cols-1 overflow-hidden rounded-xl border border-border sm:grid-cols-2">
              {tierColumns.map((plan, index) => {
                const isCurrent = plan.id === currentTier;
                return (
                  <div
                    key={plan.id}
                    className={[
                      'flex flex-col p-5',
                      index > 0 ? 'border-t border-border sm:border-l sm:border-t-0' : '',
                      isCurrent ? 'bg-primary/5' : '',
                    ].join(' ')}
                  >
                    <div className="flex min-h-[22px] items-center justify-between gap-2">
                      <span className="text-[15px] font-semibold">{plan.name}</span>
                      {isCurrent && (
                        <span className="rounded-full bg-foreground px-2 py-0.5 text-[11px] font-semibold text-background">
                          Current Plan
                        </span>
                      )}
                    </div>
                    <div className="mt-3 text-3xl font-bold tracking-tight">{plan.price.formatted}</div>
                    <p className="mb-3 mt-1 min-h-9 text-xs leading-relaxed text-muted-foreground">{plan.description}</p>
                    <dl className="mb-5 flex flex-col gap-1.5 text-sm">
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted-foreground">Included</dt>
                        <dd className="text-right font-medium">
                          {includedCreditsPhraseForCents(plan.id, plan.limits.monthlyCreditsCents)}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted-foreground">Top up</dt>
                        <dd className="text-right font-medium">{topUpRatePhrase()}</dd>
                      </div>
                    </dl>
                    <div className="mt-auto">{columnCta(plan)}</div>
                  </div>
                );
              })}
            </div>
            )}

            {!isAppleChannel && scheduledTier && scheduledTier !== currentTier && (
              <SettingsGroup label="Pending plan change">
                <SettingsRow
                  label={`Changing to ${getPlan(scheduledTier).name} at the end of this period`}
                  hint="Your current plan stays active until then."
                >
                  <Button variant="outline" size="sm" onClick={handleCancelSchedule} disabled={cancellingSchedule}>
                    {cancellingSchedule ? 'Cancelling...' : 'Keep Current Plan'}
                  </Button>
                </SettingsRow>
              </SettingsGroup>
            )}

            <SettingsSection title="Feature comparison">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[420px] border-collapse text-sm">
                  <thead>
                    <tr className="text-left text-xs text-muted-foreground">
                      <th className="border-b border-border pb-2 font-medium">Feature</th>
                      {tierColumns.map((plan) => (
                        <th key={plan.id} className="border-b border-border pb-2 font-medium">
                          {plan.name}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {featureRows.map((row) => (
                      <tr key={row.label}>
                        <td className="border-b border-border/60 py-2.5 pr-4">{row.label}</td>
                        {row.values.map((value, index) => (
                          <td key={tierColumns[index].id} className="border-b border-border/60 py-2.5 pr-4 font-medium">
                            {value}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </SettingsSection>

            <p className="text-xs text-muted-foreground">
              <Link href="/account/usage" className="text-accent-deep hover:underline">Buy more credits</Link>
              {isAppleChannel
                ? ' — top-ups never expire.'
                : ` — ${joinOr(packCredits)} credits for ${joinOr(packPrices)}. Top-ups never expire.`}
            </p>
          </div>
        )}

        {!isAppleChannel && !managedInAppStore && targetPlan && subscriptionData && (
          <PlanChangeConfirmation
            open={changePlanDialog}
            onOpenChange={setChangePlanDialog}
            currentPlan={currentPlan}
            targetPlan={targetPlan}
            onSuccess={handlePlanChangeSuccess}
          />
        )}
    </SettingsScreen>
  );
}

/**
 * Purchases route: the guard sits outside the page so that on a non-cloud deployment, or an
 * iOS binary without StoreKit, nothing renders and no /api/stripe or subscription request
 * fires, including while loading. The iOS app with StoreKit reaches it and buys through Apple.
 */
export default function PlanPage() {
  return (
    <BillingGuard surface="purchases">
      <PlanPageContent />
    </BillingGuard>
  );
}
