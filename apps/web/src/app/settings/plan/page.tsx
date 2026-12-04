'use client';

import { useState, useEffect, useRef, useMemo } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { mutate } from 'swr';
import { useTheme } from 'next-themes';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { ArrowLeft, XCircle, Loader2 } from 'lucide-react';
import { fetchWithAuth, post, getCachedCSRFToken } from '@/lib/auth/auth-fetch';
import { StripeProvider } from '@/components/billing/StripeProvider';
import { EmbeddedCheckoutForm } from '@/components/billing/EmbeddedCheckoutForm';
import { PlanChangeConfirmation } from '@/components/billing/PlanChangeConfirmation';
import { PlanCard } from '@/components/billing/PlanCard';
import { BillingGuard } from '@/components/billing/BillingGuard';
import { ApplePlanPanel } from '@/components/billing/ApplePlanPanel';
import { useBillingVisibility } from '@/hooks/useBillingVisibility';
import {
  APPLE_BILLING_CHANGED_EVENT,
  MANAGED_IN_APP_STORE_DETAIL,
  MANAGED_IN_APP_STORE_TITLE,
  type BillingProvider,
} from '@/lib/iap/apple-store-core';
import {
  getPersonalPlans,
  getPlan,
  getTierFromPriceId,
  withCreditOverrides,
  type SubscriptionTier,
  type PlanDefinition,
} from '@/lib/subscription/plans';
import { creditsCellPhrase } from '@/lib/subscription/credits';
import type { AppliedPromo } from '@/components/billing/PromoCodeInput';

interface SubscriptionData {
  subscriptionTier: SubscriptionTier;
  /**
   * MON-2 / D-OW-17: the server's included-credit figure, per tier, in whole
   * cents. The ratio is a literal in money-model.ts, identical in every
   * process, so this client bundle could derive the same number itself — there is no longer a value only the
   * server can see. Patching it from the server response anyway keeps this
   * page correct even if a FUTURE change ever makes the included-credit
   * figure depend on something genuinely server-only (a per-user grant, a
   * promo override); see withCreditOverrides in @/lib/subscription/plans.
   * Patched onto `plans` below.
   */
  planCredits?: Partial<Record<SubscriptionTier, number>>;
  subscription?: {
    status: string;
    currentPeriodStart: string;
    currentPeriodEnd: string;
    cancelAtPeriodEnd: boolean;
    scheduledPriceId?: string | null;
    scheduledChangeDate?: string | null;
  };
  /** Who sells the current paid personal plan: Stripe (web), Apple (In-App Purchase), or neither. */
  billingProvider?: BillingProvider;
}

export default function PlanPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { resolvedTheme } = useTheme();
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
      // A background refresh leaves the error on screen alone (it may be about something else).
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
      await startCheckout(target);
      return;
    }

    // If on a paid plan, show change confirmation dialog
    if (currentTier !== 'free' && targetTier !== currentTier) {
      setTargetPlan(target);
      setChangePlanDialog(true);
      return;
    }
  };

  const startCheckout = async (plan: PlanDefinition) => {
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
        setCheckoutPlan(plan);
        setClientSecret(result.clientSecret);
        setSubscriptionId(result.subscriptionId);
      } else {
        setError('Failed to initialize checkout');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start checkout');
    } finally {
      setCheckoutLoading(false);
    }
  };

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
      <div className="container mx-auto p-6">
        <div className="flex items-center justify-center min-h-64">
          <div className="text-center">
            <Loader2 className="h-8 w-8 animate-spin mx-auto mb-4" />
            <p>Loading plan information...</p>
          </div>
        </div>
      </div>
    );
  }

  // SEAT-2: personal settings offer Free and Pro; Business belongs to an org.
  // MON-2 / D-OW-17: patch each plan's credit-derived fields with the server's
  // planCredits (see the SubscriptionData.planCredits doc comment above for
  // why this still runs even though the client could now compute the same
  // number itself under the compile-time constant).
  const plans = withCreditOverrides(
    getPersonalPlans(),
    subscriptionData?.planCredits,
  );
  const currentPlan = subscriptionData ? getPlan(subscriptionData.subscriptionTier) : getPlan('free');
  const scheduledTier = subscriptionData?.subscription?.scheduledPriceId
    ? getTierFromPriceId(subscriptionData.subscription.scheduledPriceId)
    : null;
  // Bought through the App Store: Stripe must not sell, change or cancel it here.
  const managedInAppStore = !isAppleChannel && subscriptionData?.billingProvider === 'apple';
  const proPlan = plans.find((plan) => plan.id === 'pro') ?? getPlan('pro');

  return (
    <BillingGuard surface="purchases">
    <div className="container mx-auto p-6 space-y-8">
      {/* Header */}
      <div>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => router.push('/settings')}
          className="mb-4"
        >
          <ArrowLeft className="h-4 w-4 mr-2" />
          Back to Settings
        </Button>
        <div className="text-center space-y-2">
          <h1 className="text-4xl font-bold">Choose Your Plan</h1>
          <p className="text-muted-foreground text-lg max-w-2xl mx-auto">
            Select the plan that best fits your needs. Upgrade or downgrade anytime.
          </p>
        </div>
      </div>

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

      {/* Error Alert */}
      {error && (
        <Alert variant="destructive">
          <XCircle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {/* Checkout Loading */}
      {checkoutLoading && (
        <div className="flex items-center justify-center py-8">
          <Loader2 className="h-6 w-6 animate-spin mr-2" />
          <span>Preparing checkout...</span>
        </div>
      )}

      {/* Web, but the plan was bought in the iOS app: no Stripe controls for it. */}
      {managedInAppStore && (
        <Alert data-testid="managed-in-app-store">
          <AlertDescription>
            <span className="font-medium">{MANAGED_IN_APP_STORE_TITLE}.</span> {MANAGED_IN_APP_STORE_DETAIL}
          </AlertDescription>
        </Alert>
      )}

      {/* iOS with StoreKit: In-App Purchase only — never Stripe checkout or a web price. */}
      {/* Only once the status is known: an unknown status must never offer Subscribe to
          someone who may already pay on the web (that would bill one plan twice). */}
      {isAppleChannel && subscriptionData && (
        <ApplePlanPanel
          plan={proPlan}
          subscriptionTier={subscriptionData.subscriptionTier}
          billingProvider={subscriptionData.billingProvider}
          onChanged={fetchSubscriptionData}
        />
      )}

      {/* Embedded Checkout */}
      {!isAppleChannel && checkoutPlan && clientSecret && subscriptionId && (
        <Card className="max-w-lg mx-auto relative">
          <CardHeader>
            <CardTitle>Complete Your Subscription</CardTitle>
          </CardHeader>
          <CardContent>
            {/* Loading overlay during promo application */}
            {applyingPromo && (
              <div className="absolute inset-0 bg-background/80 backdrop-blur-sm z-10 flex items-center justify-center rounded-lg">
                <div className="text-center">
                  <Loader2 className="h-8 w-8 animate-spin mx-auto mb-2" />
                  <p className="text-sm font-medium">Applying promo code...</p>
                </div>
              </div>
            )}
            <StripeProvider
              key={clientSecret}
              options={stripeElementsOptions}
            >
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
          </CardContent>
        </Card>
      )}

      {/* Plan Cards - Only show when not in checkout */}
      {!isAppleChannel && !checkoutPlan && (
        <div className="mx-auto grid w-full max-w-4xl grid-cols-1 gap-6 pt-6 pb-4 md:grid-cols-2">
          {plans.map((plan) => (
            <PlanCard
              key={plan.id}
              plan={plan}
              currentTier={subscriptionData?.subscriptionTier || 'free'}
              isCurrentPlan={plan.id === subscriptionData?.subscriptionTier}
              isScheduledPlan={plan.id === scheduledTier}
              hasPendingSchedule={!!scheduledTier}
              onUpgrade={handlePlanSelect}
              onManageBilling={() => router.push('/settings/billing')}
              onCancelSchedule={handleCancelSchedule}
              cancellingSchedule={cancellingSchedule}
              actionOverride={managedInAppStore ? (
                <p className="text-center text-sm text-muted-foreground">{MANAGED_IN_APP_STORE_TITLE}</p>
              ) : undefined}
              className={plan.highlighted ? 'relative z-10' : ''}
            />
          ))}
        </div>
      )}

      {/* Feature Comparison */}
      {!checkoutPlan && (
        <Card>
          <CardHeader>
            <CardTitle className="text-center">Feature Comparison</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b">
                    <th className="text-left py-4 pr-6 font-medium">Feature</th>
                    {plans.map((plan) => (
                      <th key={plan.id} className="text-center py-4 px-4 font-medium min-w-32">
                        <div className="flex flex-col items-center gap-1">
                          <plan.icon className={`h-5 w-5 ${plan.iconColor}`} />
                          <span>{plan.name}</span>
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  <tr className="border-b">
                    <td className="py-4 pr-6">Credits</td>
                    {plans.map((plan) => (
                      <td key={plan.id} className="text-center py-4 px-4 font-semibold">
                        {creditsCellPhrase(plan.id, plan.limits.monthlyCreditsCents)}
                      </td>
                    ))}
                  </tr>
                  <tr className="border-b">
                    <td className="py-4 pr-6">AI models</td>
                    {plans.map((plan) => (
                      <td key={plan.id} className="text-center py-4 px-4">
                        {plan.limits.proModels ? (
                          <span className="font-semibold">Standard + Pro</span>
                        ) : (
                          <span className="text-muted-foreground">Standard</span>
                        )}
                      </td>
                    ))}
                  </tr>
                  <tr className="border-b">
                    <td className="py-4 pr-6">Buy more credits</td>
                    {plans.map((plan) => (
                      <td key={plan.id} className="text-center py-4 px-4 text-muted-foreground">
                        Anytime
                      </td>
                    ))}
                  </tr>
                  <tr className="border-b">
                    <td className="py-4 pr-6">Storage</td>
                    {plans.map((plan) => (
                      <td key={plan.id} className="text-center py-4 px-4 font-semibold">
                        {plan.limits.storage.formatted}
                      </td>
                    ))}
                  </tr>
                  <tr className="border-b">
                    <td className="py-4 pr-6">Max File Size</td>
                    {plans.map((plan) => (
                      <td key={plan.id} className="text-center py-4 px-4 font-semibold">
                        {plan.limits.maxFileSize.formatted}
                      </td>
                    ))}
                  </tr>
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Plan Change Confirmation Dialog */}
      {!isAppleChannel && !managedInAppStore && targetPlan && subscriptionData && (
        <PlanChangeConfirmation
          open={changePlanDialog}
          onOpenChange={setChangePlanDialog}
          currentPlan={currentPlan}
          targetPlan={targetPlan}
          onSuccess={handlePlanChangeSuccess}
        />
      )}
    </div>
    </BillingGuard>
  );
}
