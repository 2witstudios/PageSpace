'use client';

import { useState } from 'react';
import { stripeReturnPath } from '@pagespace/lib/billing/stripe-return';
import { useStripe, useElements, PaymentElement } from '@stripe/react-stripe-js';
import { MarketingLink } from '@/imago/retained/components/ui/MarketingLink';
import { Button } from '@/imago/retained/components/ui/button';
import { Alert, AlertDescription } from '@/imago/retained/components/ui/alert';
import { Badge } from '@/imago/retained/components/ui/badge';
import { Loader2, AlertCircle, Tag } from 'lucide-react';
import type { PlanDefinition } from '@/imago/retained/lib/subscription/plans';
import { PromoCodeInput, type AppliedPromo } from './PromoCodeInput';
import { post } from '@/imago/retained/lib/auth/auth-fetch';
import { centsFromDollars, dollarsFromCents } from '@/imago/retained/lib/subscription/credits';

interface ApplyPromoResponse {
  success: boolean;
  subscriptionId: string;
  clientSecret?: string;
  amountDue: number;
  discount: {
    couponId: string;
    percentOff: number | null;
    amountOff: number | null;
  } | null;
}

interface EmbeddedCheckoutFormProps {
  plan: PlanDefinition;
  subscriptionId: string;
  appliedPromo: AppliedPromo | null;
  onPromoApplied: (promo: AppliedPromo | null) => void;
  onApplyingPromoChange: (applying: boolean) => void;
  onConfirmingChange: (confirming: boolean) => void;
  onSuccess: () => void;
  onCancel: () => void;
  onSubscriptionRecreated?: (newSubscriptionId: string, newClientSecret: string) => void;
}

/**
 * Embedded checkout form using Stripe PaymentElement.
 * Used for new subscriptions (free -> paid).
 */
export function EmbeddedCheckoutForm({
  plan,
  subscriptionId,
  appliedPromo,
  onPromoApplied,
  onApplyingPromoChange,
  onConfirmingChange,
  onSuccess,
  onCancel,
  onSubscriptionRecreated,
}: EmbeddedCheckoutFormProps) {
  const stripe = useStripe();
  const elements = useElements();
  const [error, setError] = useState<string | null>(null);
  const [processing, setProcessing] = useState(false);
  const [elementReady, setElementReady] = useState(false);

  // Format amount in cents to currency string
  const formatAmount = (cents: number) => {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
    }).format(dollarsFromCents(cents));
  };

  // Calculate discounted price if promo is applied
  const originalPriceCents = centsFromDollars(plan.price.monthly);
  const discountedPriceCents = appliedPromo
    ? appliedPromo.discount.discountedAmount
    : originalPriceCents;

  // Handle promo code application - cancels old subscription and recreates with promo
  const handlePromoApplied = async (promo: AppliedPromo | null) => {
    if (!promo) {
      onPromoApplied(null);
      return;
    }

    onApplyingPromoChange(true);
    setError(null);

    try {
      // Apply promo by recreating subscription with promo applied from the start
      // This is necessary for "first-time customer" promos to work
      const result = await post<ApplyPromoResponse>('/api/stripe/apply-promo', {
        subscriptionId,
        promotionCodeId: promo.promotionCodeId,
      });

      // Update promo state BEFORE triggering recreation so it survives the remount
      onPromoApplied(promo);

      // If subscription was recreated, update parent with new subscription details
      if (result.clientSecret && onSubscriptionRecreated) {
        onSubscriptionRecreated(result.subscriptionId, result.clientSecret);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply promotion code');
    } finally {
      onApplyingPromoChange(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();

    if (!stripe || !elements) {
      return;
    }

    setProcessing(true);
    setError(null);

    try {
      const { error: submitError } = await elements.submit();
      if (submitError) {
        setError(submitError.message || 'An error occurred');
        setProcessing(false);
        return;
      }

      // Stripe may leave this document for payment verification before the subscription is active.
      onConfirmingChange(true);
      const result = await stripe.confirmPayment({
        elements,
        confirmParams: {
          return_url: new URL(stripeReturnPath('imago', 'plan', 'success'), window.location.origin).href,
        },
        redirect: 'if_required',
      });

      if (result.error) {
        onConfirmingChange(false);
        setError(result.error.message || 'Payment failed');
        setProcessing(false);
      } else if (result.paymentIntent?.status === 'succeeded') {
        onSuccess();
      }
    } catch {
      onConfirmingChange(false);
      setError('An unexpected error occurred');
      setProcessing(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      {/* Plan Summary */}
      <div className="bg-muted/50 rounded-lg p-4 border">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="font-semibold">{plan.displayName}</h3>
            <p className="text-sm text-muted-foreground">{plan.description}</p>
          </div>
          <div className="text-right">
            {appliedPromo ? (
              <>
                <div className="text-lg line-through text-muted-foreground">
                  {plan.price.formatted}
                </div>
                <div className="text-2xl font-bold text-green-600 dark:text-green-400">
                  {formatAmount(discountedPriceCents)}
                </div>
                <div className="text-sm text-muted-foreground">
                  {appliedPromo.coupon.duration === 'once'
                    ? 'for the first month'
                    : appliedPromo.coupon.duration === 'repeating'
                      ? `per month for ${appliedPromo.coupon.durationInMonths} months`
                      : 'per month'}
                </div>
              </>
            ) : (
              <>
                <div className="text-2xl font-bold">{plan.price.formatted}</div>
                <div className="text-sm text-muted-foreground">per month</div>
              </>
            )}
          </div>
        </div>
        {/* Promo Code Badge */}
        {appliedPromo && (
          <div className="mt-3 pt-3 border-t flex items-center gap-2">
            <Tag className="h-4 w-4 text-green-600 dark:text-green-400" />
            <span className="text-sm font-medium text-green-600 dark:text-green-400">
              {appliedPromo.code}
            </span>
            <Badge variant="secondary" className="bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200">
              {appliedPromo.discount.savingsFormatted} off
            </Badge>
          </div>
        )}
      </div>

      {/* Promo Code Input */}
      {plan.stripePriceId && !appliedPromo && (
        <PromoCodeInput
          priceId={plan.stripePriceId}
          onPromoApplied={handlePromoApplied}
          disabled={processing}
        />
      )}

      {/* Payment Element */}
      <div className="space-y-2">
        <label className="text-sm font-medium">Payment Details</label>
        <PaymentElement
          options={{
            layout: 'tabs',
            wallets: {
              googlePay: 'never',
              applePay: 'never',
            },
          }}
          onReady={() => setElementReady(true)}
          onLoadError={(event) => {
            setError(event.error?.message || 'Failed to load payment form. Please try again.');
          }}
        />
      </div>

      {/* Error Display */}
      {error && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {/* Actions */}
      <div className="flex gap-3 pt-2">
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={processing}
          className="flex-1"
        >
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={!stripe || processing || !elementReady}
          className="flex-1"
        >
          {processing ? (
            <>
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              Processing...
            </>
          ) : (
            `Subscribe to ${plan.name}`
          )}
        </Button>
      </div>

      {/* Terms */}
      <p className="text-xs text-muted-foreground text-center">
        By subscribing, you agree to our terms of service. You can cancel anytime. Payment is
        processed by Stripe. See our{' '}
        <MarketingLink href="/privacy" className="underline hover:text-foreground">
          Privacy Policy
        </MarketingLink>{' '}
        and{' '}
        <MarketingLink href="/subprocessors" className="underline hover:text-foreground">
          Subprocessors
        </MarketingLink>{' '}
        page.
      </p>
    </form>
  );
}
