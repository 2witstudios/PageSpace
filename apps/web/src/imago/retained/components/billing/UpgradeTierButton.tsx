'use client';

import { useRouter } from '@/imago/retained-adapters/navigation';
import { Button } from '@/imago/retained/components/ui/button';
import { PLANS } from '@/imago/retained/lib/subscription/plans';
import { cn } from '@/imago/retained/lib/utils';
import { useBillingVisibility } from '@/imago/retained/hooks/useBillingVisibility';

interface UpgradeTierButtonProps {
  /** Whether the current user is on the free tier — the only tier this CTA targets. */
  isFree: boolean;
  /** Merged over the default classes — e.g. to drop the navbar's `hidden sm:flex` collapsing on a full-width surface. */
  className?: string;
}

const UpgradeIcon = PLANS.pro.icon;

/**
 * CTA driving free-tier users toward a paid plan — buying credits alone doesn't
 * unlock premium models, so this sits next to "Buy credits" as the other half of
 * the upsell. Takes tier as a prop rather than fetching its own balance: callers
 * (CreditBalance, CreditBalanceCard) already hold it after resolving billingEnabled,
 * so a second useCreditBalance() instance here would just add a redundant
 * SWR/socket subscription for data the parent already has. Billing *visibility*
 * (iOS Capacitor / billing-disabled deployments) is still self-checked here via
 * the cheap, subscription-free useBillingVisibility() — this button routes to
 * /settings/plan, a billing surface that must stay hidden wherever BuyCreditsButton
 * already self-hides, and every caller should be able to render it unconditionally
 * without separately remembering to wrap it in `showPurchases && ...`.
 */
export function UpgradeTierButton({ isFree, className }: UpgradeTierButtonProps) {
  const router = useRouter();
  const { showPurchases } = useBillingVisibility();

  // The plan page sells on either store (In-App Purchase in the iOS app with StoreKit).
  if (!showPurchases || !isFree) return null;

  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() => router.push('/settings/plan')}
      className={cn(
        'hidden sm:flex items-center gap-1.5 border-primary/30 text-primary hover:bg-primary/10',
        className,
      )}
    >
      <UpgradeIcon className="h-4 w-4" />
      Upgrade
    </Button>
  );
}
