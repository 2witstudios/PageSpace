'use client';

import { useState } from 'react';
import useSWR from 'swr';
import { Button } from '@/imago/retained/components/ui/button';
import { Alert, AlertDescription } from '@/imago/retained/components/ui/alert';
import { Info, Loader2 } from 'lucide-react';
import { fetchWithAuth } from '@/imago/retained/lib/auth/auth-fetch';
import { useBillingVisibility } from '@/imago/retained/hooks/useBillingVisibility';
import type { BillingProvider } from '@/imago/retained/lib/iap/apple-store-core';

async function fetchStatus(url: string): Promise<{ billingProvider?: BillingProvider; appStoreRenews?: boolean }> {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw new Error(`Failed to fetch: ${response.status}`);
  return response.json();
}

export const APP_STORE_DELETION_NOTICE =
  'Deleting your account does not cancel your App Store subscription. Cancel it in your App Store subscriptions first to stop being charged.';

/** Where to cancel when this client cannot open Apple's sheet (a browser, an older app). */
export const APP_STORE_CANCEL_ELSEWHERE = 'On your iPhone or iPad: Settings › Apple ID › Subscriptions.';

/**
 * For anyone Apple will charge again, on every client: account deletion cannot cancel an
 * Apple-billed subscription, so say so wherever the account can be deleted. The iOS app
 * with StoreKit also offers Apple's Manage Subscriptions sheet; elsewhere the notice says
 * where to cancel. Renders nothing for anyone else.
 */
export function AppStoreSubscriptionDeletionNotice() {
  const { channel, isReady } = useBillingVisibility();
  const isApple = channel === 'apple';
  const { data, error } = useSWR(isReady ? '/api/subscriptions/status' : null, fetchStatus, { revalidateOnFocus: false });
  const [opening, setOpening] = useState(false);

  // Apple may charge again even when it does not sell the current plan (billing retry, or a
  // second subscription beside a Stripe plan), so the server's renewal flag decides. A status
  // that cannot be read warns anyway: unknown is never taken as "no subscription".
  const warns = error !== undefined || (data !== undefined && (data.appStoreRenews === true || data.billingProvider === 'apple'));
  if (!warns) return null;

  const manage = async () => {
    setOpening(true);
    try {
      const { manageAppleSubscriptions } = await import('@/imago/retained/lib/iap/apple-store');
      await manageAppleSubscriptions();
    } catch (err) {
      console.error('[AppStoreSubscriptionDeletionNotice] could not open Manage Subscriptions', err);
    } finally {
      setOpening(false);
    }
  };

  return (
    <Alert className="mt-4" data-testid="app-store-deletion-notice">
      <Info className="h-4 w-4" />
      <AlertDescription className="space-y-3">
        <p>{APP_STORE_DELETION_NOTICE}</p>
        {isApple ? (
          <Button variant="outline" size="sm" onClick={manage} disabled={opening}>
            {opening ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
            Manage Subscription
          </Button>
        ) : (
          <p className="text-sm text-muted-foreground">{APP_STORE_CANCEL_ELSEWHERE}</p>
        )}
      </AlertDescription>
    </Alert>
  );
}
