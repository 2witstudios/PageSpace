'use client';

import { useState, useEffect, useCallback } from 'react';
import { useRouter, useSearchParams } from '@/imago/retained-adapters/navigation';
import Link from '@/imago/retained-adapters/link';
import { Button } from '@/imago/retained/components/ui/button';
import { Alert, AlertDescription } from '@/imago/retained/components/ui/alert';
import { Badge } from '@/imago/retained/components/ui/badge';
import {
  CheckCircle,
  XCircle,
  Loader2,
  Clock,
  AlertTriangle,
  ExternalLink,
} from 'lucide-react';
import { fetchWithAuth } from '@/imago/retained/lib/auth/auth-fetch';
import { InvoiceList, type Invoice } from '@/imago/retained/components/billing/InvoiceList';
import { UpcomingInvoice } from '@/imago/retained/components/billing/UpcomingInvoice';
import { BillingAddressForm, type BillingAddress } from '@/imago/retained/components/billing/BillingAddressForm';
import { BillingGuard } from '@/imago/retained/components/billing/BillingGuard';
import { useBillingVisibility } from '@/imago/retained/hooks/useBillingVisibility';
import { getPlan, getPlanFromPriceId, type SubscriptionTier } from '@/imago/retained/lib/subscription/plans';
import { includedCreditsPhraseForCents, MONTHLY_CREDIT_CENTS, topUpRatePhrase } from '@/imago/retained/lib/subscription/credits';
import { post } from '@/imago/retained/lib/auth/auth-fetch';
import {
  SettingsGroup,
  SettingsRow,
  SettingsScreen,
  SettingsSection,
} from '@/imago/ui/settings/settings-screen/settings-screen';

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
}

interface UpcomingInvoiceData {
  invoice: {
    amountDue: number;
    total: number;
    currency: string;
    nextPaymentAttempt: string | null;
    lines: Array<{ description: string | null; amount: number }>;
  } | null;
}

function BillingPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { isReady, hideBilling } = useBillingVisibility();
  const showBillingSections = isReady && !hideBilling;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [subscriptionData, setSubscriptionData] = useState<SubscriptionData | null>(null);

  const [portalLoading, setPortalLoading] = useState(false);
  const [portalError, setPortalError] = useState<string | null>(null);

  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [invoicesHasMore, setInvoicesHasMore] = useState(false);
  const [invoicesLoading, setInvoicesLoading] = useState(false);

  const [upcomingInvoice, setUpcomingInvoice] = useState<UpcomingInvoiceData['invoice']>(null);

  const [billingAddress, setBillingAddress] = useState<BillingAddress | null>(null);
  const [billingName, setBillingName] = useState<string | null>(null);

  const [cancellingSchedule, setCancellingSchedule] = useState(false);
  const [reactivating, setReactivating] = useState(false);

  const success = searchParams.get('success');

  const fetchAllData = useCallback(async () => {
    setLoading(true);
    setError(null);

    try {
      await Promise.all([
        fetchSubscription(),
        fetchInvoices(),
        fetchUpcomingInvoice(),
        fetchBillingAddress(),
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load billing data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchAllData();
  }, [fetchAllData]);

  useEffect(() => {
    if (success) {
      const timer = setTimeout(() => {
        router.replace('/settings/billing');
      }, 5000);
      return () => clearTimeout(timer);
    }
  }, [success, router]);

  const fetchSubscription = async () => {
    const res = await fetchWithAuth('/api/subscriptions/status');
    if (res.ok) {
      const data = await res.json();
      setSubscriptionData(data);
    }
  };

  const fetchInvoices = async (startingAfter?: string) => {
    setInvoicesLoading(true);
    try {
      const url = startingAfter
        ? `/api/stripe/invoices?limit=10&starting_after=${startingAfter}`
        : '/api/stripe/invoices?limit=10';
      const res = await fetchWithAuth(url);
      if (res.ok) {
        const data = await res.json();
        if (startingAfter) {
          setInvoices((prev: Invoice[]) => [...prev, ...(data.invoices || [])]);
        } else {
          setInvoices(data.invoices || []);
        }
        setInvoicesHasMore(data.hasMore || false);
      }
    } finally {
      setInvoicesLoading(false);
    }
  };

  const fetchUpcomingInvoice = async () => {
    const res = await fetchWithAuth('/api/stripe/upcoming-invoice');
    if (res.ok) {
      const data = await res.json();
      setUpcomingInvoice(data.invoice);
    }
  };

  const fetchBillingAddress = async () => {
    const res = await fetchWithAuth('/api/stripe/billing-address');
    if (res.ok) {
      const data = await res.json();
      setBillingAddress(data.address);
      setBillingName(data.name);
    }
  };

  const handleLoadMoreInvoices = () => {
    if (invoices.length > 0) {
      fetchInvoices(invoices[invoices.length - 1].id);
    }
  };

  const handleCancelSchedule = async () => {
    setCancellingSchedule(true);
    try {
      const result = await post<{ success?: boolean; error?: string }>('/api/stripe/cancel-schedule', {});
      if (result.success) {
        await fetchSubscription();
        await fetchUpcomingInvoice();
      } else {
        setError(result.error || 'Failed to cancel pending plan change');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel pending plan change');
    } finally {
      setCancellingSchedule(false);
    }
  };

  const handleReactivate = async () => {
    setReactivating(true);
    setError(null);
    try {
      await post('/api/stripe/reactivate-subscription', {});
      await Promise.all([fetchSubscription(), fetchUpcomingInvoice()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reactivate subscription');
    } finally {
      setReactivating(false);
    }
  };

  const handleManagePaymentMethods = async () => {
    setPortalLoading(true);
    setPortalError(null);
    try {
      const result = await post<{ url: string }>('/api/stripe/portal', {});
      window.location.href = result.url;
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (message !== 'No Stripe customer found') {
        console.error('Failed to open Stripe billing portal', err);
      }
      setPortalError(
        message === 'No Stripe customer found'
          ? 'No payment methods on file. Subscribe to a paid plan to add payment methods.'
          : 'Failed to open billing portal. Please try again.'
      );
      setPortalLoading(false);
    }
  };

  if (loading) {
    return (
      <SettingsScreen title="Billing">
        <div className="flex min-h-64 items-center justify-center text-muted-foreground">
          <div className="text-center">
            <Loader2 className="mx-auto mb-4 h-8 w-8 animate-spin" />
            <p>Loading billing information...</p>
          </div>
        </div>
      </SettingsScreen>
    );
  }

  const plan = subscriptionData ? getPlan(subscriptionData.subscriptionTier) : getPlan('free');
  const isPaid = subscriptionData?.subscriptionTier !== 'free';
  const isCanceling = subscriptionData?.subscription?.cancelAtPeriodEnd;
  const scheduledPriceId = subscriptionData?.subscription?.scheduledPriceId;
  const scheduledPlan = scheduledPriceId ? getPlanFromPriceId(scheduledPriceId) : null;
  const scheduledChangeDate = subscriptionData?.subscription?.scheduledChangeDate;

  // Never display a past period-end date. If Stripe's currentPeriodEnd is stale (webhook
  // delay or renewal in progress), project the next expected date instead.
  const rawPeriodEnd = subscriptionData?.subscription?.currentPeriodEnd
    ? new Date(subscriptionData.subscription.currentPeriodEnd)
    : null;
  const displayPeriodEnd = (() => {
    if (!rawPeriodEnd) return null;
    const now = new Date();
    if (rawPeriodEnd >= now) return rawPeriodEnd;
    const addMonth = (from: Date): Date => {
      const d = new Date(from);
      const day = d.getUTCDate();
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() + 1);
      const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
      d.setUTCDate(Math.min(day, lastDay));
      return d;
    };
    let projected = addMonth(rawPeriodEnd);
    while (projected <= now) projected = addMonth(projected);
    return projected;
  })();

  const priceLine = [
    `${plan.price.formatted}${plan.price.monthly > 0 ? '/month' : ''}`,
    isPaid && displayPeriodEnd ? `${isCanceling ? 'Ends' : 'Renews'} ${displayPeriodEnd.toLocaleDateString()}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <SettingsScreen
      title="Billing"
      lede="Your subscription, invoices and billing address. Payments are processed by Stripe."
    >
      {success && (
        <Alert className="border-green-200 bg-green-50 dark:border-green-800 dark:bg-green-950/20">
          <CheckCircle className="h-4 w-4 text-green-600" />
          <AlertDescription className="text-green-800 dark:text-green-200">
            Billing updated successfully!
          </AlertDescription>
        </Alert>
      )}

      {error && (
        <Alert variant="destructive">
          <XCircle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {showBillingSections && (
        <SettingsSection title="Subscription">
          {isCanceling && (
            <Alert>
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription>
                Your subscription will end on{' '}
                {displayPeriodEnd?.toLocaleDateString()}.
                <Button
                    variant="outline"
                    size="sm"
                    className="ml-2"
                    onClick={handleReactivate}
                    disabled={reactivating}
                  >
                    {reactivating ? 'Reactivating…' : 'Keep Current Plan'}
                  </Button>
              </AlertDescription>
            </Alert>
          )}

          {scheduledPlan && !isCanceling && (
            <Alert className="border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-950/20">
              <Clock className="h-4 w-4 text-blue-600" />
              <AlertDescription className="flex items-center justify-between text-blue-800 dark:text-blue-200">
                <span>
                  Changing to {scheduledPlan.displayName} on{' '}
                  {scheduledChangeDate ? new Date(scheduledChangeDate).toLocaleDateString() : 'next billing period'}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleCancelSchedule}
                  disabled={cancellingSchedule}
                  className="ml-4"
                >
                  {cancellingSchedule ? (
                    <>
                      <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                      Cancelling...
                    </>
                  ) : (
                    'Keep Current Plan'
                  )}
                </Button>
              </AlertDescription>
            </Alert>
          )}

          <SettingsGroup label="Subscription">
            <SettingsRow
              label={
                <span className="flex items-center gap-2">
                  {plan.displayName}
                  {isPaid && (
                    <Badge variant={isCanceling ? 'secondary' : 'default'}>
                      {isCanceling ? 'Canceling' : subscriptionData?.subscription?.status}
                    </Badge>
                  )}
                </span>
              }
              hint={priceLine}
            >
              <Link href="/settings/plan">
                <Button variant="outline">{isPaid ? 'Change plan' : 'Upgrade'}</Button>
              </Link>
            </SettingsRow>
            <SettingsRow label="Included">
              <span className="text-sm font-medium">{includedCreditsPhraseForCents(plan.id, MONTHLY_CREDIT_CENTS[plan.id])}</span>
            </SettingsRow>
            <SettingsRow label="Top up">
              <span className="text-sm font-medium">{topUpRatePhrase()}</span>
            </SettingsRow>
          </SettingsGroup>
        </SettingsSection>
      )}

      {showBillingSections && (
        <SettingsSection
          title="Payment methods"
          description="Add, remove, or update cards securely in the Stripe customer portal."
          actions={
            <Button onClick={handleManagePaymentMethods} disabled={portalLoading}>
              {portalLoading ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Opening...
                </>
              ) : (
                <>
                  <ExternalLink className="mr-2 h-4 w-4" />
                  Manage payment methods
                </>
              )}
            </Button>
          }
        >
          {portalError && (
            <Alert variant="destructive">
              <XCircle className="h-4 w-4" />
              <AlertDescription>{portalError}</AlertDescription>
            </Alert>
          )}
        </SettingsSection>
      )}

      {showBillingSections && isPaid && (
        <SettingsSection title="Upcoming invoice">
          <UpcomingInvoice invoice={upcomingInvoice} />
        </SettingsSection>
      )}

      {showBillingSections && (
        <SettingsSection title="Invoice history">
          <InvoiceList
            invoices={invoices}
            hasMore={invoicesHasMore}
            onLoadMore={handleLoadMoreInvoices}
            loading={invoicesLoading}
          />
        </SettingsSection>
      )}

      {showBillingSections && (
        <SettingsSection title="Billing address" description="Printed on invoices and receipts.">
          <BillingAddressForm
            address={billingAddress}
            name={billingName}
            onUpdate={fetchBillingAddress}
          />
        </SettingsSection>
      )}
    </SettingsScreen>
  );
}

/**
 * Every section on this page is billing, so on iOS the route rendered as a bare
 * "Billing" header over nothing — and still fetched `/api/stripe/*` on mount.
 * Guarding the whole route (the pattern `/settings/plan` already uses) redirects
 * instead, and stops the child mounting at all so those fetches never fire.
 */
export default function BillingPage() {
  return (
    <BillingGuard>
      <BillingPageContent />
    </BillingGuard>
  );
}
