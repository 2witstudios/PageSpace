'use client';

import { useState } from 'react';
import { useRouter, usePathname } from '@/imago/retained-adapters/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/imago/retained/components/ui/dropdown-menu';
import { Coins, CreditCard, Loader2 } from 'lucide-react';
import { post } from '@/lib/auth/auth-fetch';
import {
  CREDIT_PACK_LIST,
  centsFromCredits,
  dollarsFromCents,
  formatCreditCount,
  creditPackPriceCents,
  creditsFromDollars,
  formatDollars,
  validateTopupCredits,
  CREDIT_TOPUP_MIN_CREDITS,
  CREDIT_TOPUP_MAX_CREDITS,
} from '@/imago/retained/lib/subscription/credits';

const TOPUP_MIN_CENTS = centsFromCredits(CREDIT_TOPUP_MIN_CREDITS);
const TOPUP_MAX_CENTS = centsFromCredits(CREDIT_TOPUP_MAX_CREDITS);
import { useBillingVisibility } from '@/imago/retained/hooks/useBillingVisibility';
import { useCreditBalance } from '@/imago/retained/hooks/useCreditBalance';
import { useAppleProducts } from '@/hooks/useAppleProducts';
import { purchaseResultMessage } from '@/lib/iap/apple-store-core';

interface BuyCreditsButtonProps {
  /** Visual variant for the trigger button. */
  variant?: 'default' | 'outline' | 'secondary' | 'ghost';
  size?: 'default' | 'sm' | 'lg' | 'icon';
  className?: string;
  /** Override the trigger label (defaults to "Buy credits"). */
  label?: string;
}

/** Body for the top-up checkout: either a fixed pack id or a custom whole-cent amount. */
type TopupBody = { packId: string } | { credits: number };

/**
 * "Buy credits" trigger that opens a menu of top-up packs (sourced from `CREDIT_PACKS`
 * via the in-app credits helper) PLUS a custom-amount field, and starts a one-time
 * Stripe Checkout session for the chosen amount, redirecting to the hosted page. On
 * success the webhook funds the user's top-up bucket (paying down any debt first);
 * Stripe returns the user to Imago’s Usage page.
 */
export function BuyCreditsButton({
  variant = 'default',
  size = 'sm',
  className,
  label = 'Buy credits',
}: BuyCreditsButtonProps) {
  const router = useRouter();
  const pathname = usePathname();
  const { showBilling, showPurchases, channel } = useBillingVisibility();
  const { balance } = useCreditBalance();
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [customDollars, setCustomDollars] = useState('');
  const isFree = balance?.subscriptionTier === 'free';

  const startCheckout = async (body: TopupBody, key: string) => {
    setLoadingKey(key);
    setError(null);
    try {
      const { url } = await post<{ url: string }>('/api/stripe/create-credit-topup', { ...body, returnSurface: 'imago' });
      if (url) {
        window.location.href = url;
      } else {
        setError('Could not start checkout. Please try again.');
        setLoadingKey(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start checkout. Please try again.');
      setLoadingKey(null);
    }
  };

  const handleBuyCustom = () => {
    const dollars = Number.parseFloat(customDollars);
    if (!Number.isFinite(dollars)) {
      setError('Enter a dollar amount.');
      return;
    }
    // The buyer types dollars; a top-up buys credits at the full rate (no ratio), and
    // the route validates the same credit count against the same bounds.
    const credits = validateTopupCredits(creditsFromDollars(dollars));
    if (credits === null) {
      setError(
        `Enter an amount between ${formatDollars(TOPUP_MIN_CENTS)} and ${formatDollars(TOPUP_MAX_CENTS)}, in steps of ${formatDollars(centsFromCredits(1))}.`,
      );
      return;
    }
    void startCheckout({ credits }, 'custom');
  };

  const isLoading = loadingKey !== null;

  // An AI agent account buys nothing, in either store.
  if (!showPurchases) return null;

  // The iOS app with StoreKit sells the App Store credit packs instead (no custom
  // amount, no Stripe). Self-routing here keeps every call site compliant,
  // including the out-of-credits chat error CTAs.
  if (channel === 'apple') {
    return <AppleBuyCreditsButton variant={variant} size={size} className={className} label={label} isFree={isFree} />;
  }

  // Hide on iOS binaries without StoreKit (App Store policy — no in-app Stripe
  // purchases) and on billing-disabled deployments.
  if (!showBilling) return null;

  return (
    <div className={className}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant={variant} size={size} disabled={isLoading}>
            {isLoading ? (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            ) : (
              <CreditCard className="h-4 w-4 mr-2" />
            )}
            {label}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" aria-label="Add credits">
          {/* Plain content (not a DropdownMenuItem), same reasoning as the custom-amount
              block below: stop keydown propagation so Radix typeahead doesn't hijack it. */}
          <div
            className="flex items-center justify-between px-2 py-1.5"
            onKeyDown={(e) => e.stopPropagation()}
          >
            <DropdownMenuLabel className="p-0">Add credits</DropdownMenuLabel>
            {pathname !== '/settings/usage' && (
              <button
                type="button"
                onClick={() => router.push('/settings/usage')}
                className="text-xs text-muted-foreground hover:underline"
              >
                View usage →
              </button>
            )}
          </div>
          <DropdownMenuSeparator />
          {CREDIT_PACK_LIST.map((pack) => (
            <DropdownMenuItem
              key={pack.id}
              disabled={isLoading}
              onSelect={(e) => {
                e.preventDefault();
                void startCheckout({ packId: pack.id }, pack.id);
              }}
            >
              {loadingKey === pack.id ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <CreditCard className="h-4 w-4 mr-2" />
              )}
              {pack.label}
              <span className="ml-auto pl-4 text-xs text-muted-foreground">{formatDollars(creditPackPriceCents(pack))}</span>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
            Or a custom amount ({formatDollars(TOPUP_MIN_CENTS)}–
            {formatDollars(TOPUP_MAX_CENTS)})
          </DropdownMenuLabel>
          {/* Plain content (not a DropdownMenuItem) so interacting doesn't close the
              menu; stop keydown propagation so Radix typeahead doesn't hijack typing. */}
          <div
            className="flex items-center gap-2 px-2 py-1.5"
            onKeyDown={(e) => e.stopPropagation()}
          >
            <span className="text-sm text-muted-foreground">$</span>
            <Input
              type="number"
              inputMode="decimal"
              min={dollarsFromCents(TOPUP_MIN_CENTS)}
              max={dollarsFromCents(TOPUP_MAX_CENTS)}
              step="1"
              placeholder="25"
              value={customDollars}
              onChange={(e) => setCustomDollars(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleBuyCustom();
                }
              }}
              className="h-8 w-24"
              disabled={isLoading}
            />
            <Button
              size="sm"
              className="h-8"
              disabled={isLoading || customDollars.trim() === ''}
              onClick={handleBuyCustom}
            >
              {loadingKey === 'custom' ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Add'}
            </Button>
          </div>
          {isFree && (
            <>
              <DropdownMenuSeparator />
              <div className="px-2 py-2 flex items-center justify-between gap-2 rounded-sm bg-primary/5">
                <p className="text-xs text-muted-foreground">
                  Free plan — premium models need a paid plan.
                </p>
                <button
                  type="button"
                  onClick={() => router.push('/settings/plan')}
                  className="text-xs font-medium text-primary hover:underline shrink-0"
                >
                  Upgrade →
                </button>
              </div>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {error && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}

interface AppleBuyCreditsButtonProps {
  variant?: 'default' | 'outline' | 'secondary' | 'ghost';
  size?: 'default' | 'sm' | 'lg' | 'icon';
  className?: string;
  label?: string;
  /** Whether the user is on the free tier (adds the upgrade hint). */
  isFree: boolean;
}

/**
 * "Buy credits" on the Apple billing channel: the three App Store credit packs
 * at StoreKit's localized prices, bought through In-App Purchase. No custom
 * amount — that is a web-only (Stripe) top-up.
 */
function AppleBuyCreditsButton({
  variant = 'default',
  size = 'sm',
  className,
  label = 'Buy credits',
  isFree,
}: AppleBuyCreditsButtonProps) {
  const router = useRouter();
  const pathname = usePathname();
  const { creditPacks, isLoading, isError } = useAppleProducts(true);
  const [buying, setBuying] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'success' | 'info' | 'error'; text: string } | null>(null);

  const buy = async (productId: string) => {
    setBuying(productId);
    setNotice(null);
    try {
      const { purchaseAppleProduct } = await import('@/lib/iap/apple-store');
      setNotice(purchaseResultMessage(await purchaseAppleProduct(productId)));
    } catch (err) {
      // e.g. a stale chunk after a deploy — the iOS shell loads the remote web app.
      setNotice({ tone: 'error', text: err instanceof Error && err.message ? err.message : 'The purchase could not start. Please try again.' });
    } finally {
      setBuying(null);
    }
  };

  const busy = buying !== null;

  return (
    <div className={className}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant={variant} size={size} disabled={busy}>
            {busy ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Coins className="h-4 w-4 mr-2" />}
            {label}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <div className="flex items-center justify-between px-2 py-1.5" onKeyDown={(e) => e.stopPropagation()}>
            <DropdownMenuLabel className="p-0">Add credits</DropdownMenuLabel>
            {pathname !== '/settings/usage' && (
              <button
                type="button"
                onClick={() => router.push('/settings/usage')}
                className="text-xs text-muted-foreground hover:underline"
              >
                View usage →
              </button>
            )}
          </div>
          <DropdownMenuSeparator />
          {isLoading && (
            <DropdownMenuItem disabled>
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              Loading…
            </DropdownMenuItem>
          )}
          {!isLoading && creditPacks.length === 0 && (
            <DropdownMenuItem disabled>
              {isError ? 'The App Store is unavailable right now.' : 'Credit packs are not available right now.'}
            </DropdownMenuItem>
          )}
          {creditPacks.map((pack) => (
            <DropdownMenuItem
              key={pack.productId}
              disabled={busy}
              onSelect={(e) => {
                e.preventDefault();
                void buy(pack.productId);
              }}
            >
              {buying === pack.productId ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <Coins className="h-4 w-4 mr-2" />
              )}
              {pack.kind === 'consumable' ? `${formatCreditCount(centsFromCredits(pack.credits))} credits` : pack.displayName}
              <span className="ml-auto pl-4 text-xs text-muted-foreground">{pack.displayPrice}</span>
            </DropdownMenuItem>
          ))}
          {isFree && (
            <>
              <DropdownMenuSeparator />
              <div className="px-2 py-2 flex items-center justify-between gap-2 rounded-sm bg-primary/5">
                <p className="text-xs text-muted-foreground">Free plan — premium models need a paid plan.</p>
                <button
                  type="button"
                  onClick={() => router.push('/settings/plan')}
                  className="text-xs font-medium text-primary hover:underline shrink-0"
                >
                  Upgrade →
                </button>
              </div>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {notice && (
        <p
          className={`mt-1 text-xs ${notice.tone === 'error' ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}`}
          role="status"
        >
          {notice.text}
        </p>
      )}
    </div>
  );
}
