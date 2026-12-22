'use client';

// The out-of-credits alert in Imago's column (IMC-10.10): a turn refused with
// out_of_credits (402) says so in the v3 look, offers the retained "Buy credits"
// menu and, wherever a store may sell, the Pro upsell that opens the plan page
// (Stripe on the web, In-App Purchase in the iOS app with StoreKit).

import { useChatErrorStore } from '@/imago/retained/stores/useChatErrorStore';
import Link from '@/imago/retained-adapters/link';
import { BuyCreditsButton } from '@/imago/retained/components/billing/BuyCreditsButton';
import { useBillingVisibility } from '@/imago/retained/hooks/useBillingVisibility';
import { monthlyCreditsPhrase } from '@/imago/retained/lib/subscription/credits';

export const OUT_OF_CREDITS_COPY =
  "You're out of credits. Add credits, or more arrive with your next monthly allowance.";

/** Pro's monthly allowance, from the plan constants: "Upgrade to Pro — 150 credits/month". */
export const UPGRADE_TO_PRO_LABEL = `Upgrade to Pro — ${monthlyCreditsPhrase('pro')}`;

/** Imago's own plan page (the Imago shell prefixes its base path). */
export const PLAN_HREF = '/account/plan';

const alertClass = 'mx-2 mb-2 flex flex-col gap-2 rounded-md border border-hairline bg-tint p-3';
const copyClass = 'text-sm text-status-danger';
const actionsClass = 'flex flex-wrap items-center gap-2';
const upsellClass = 'text-sm font-medium text-accent-deep underline underline-offset-2';

/** The alert for the shown conversation's out-of-credits cause; nothing for any other cause. */
export function OutOfCreditsAlert({ conversationId }: { readonly conversationId: string | null }) {
  const cause = useChatErrorStore((state) => (conversationId ? (state.byConversationId[conversationId] ?? null) : null));
  // False on billing-disabled deployments and on iOS binaries without StoreKit (guideline 3.1.1).
  const { showPurchases } = useBillingVisibility();
  if (cause?.code !== 'out_of_credits') return null;
  return (
    <div role="alert" className={alertClass}>
      <p className={copyClass}>{OUT_OF_CREDITS_COPY}</p>
      <div className={actionsClass}>
        <BuyCreditsButton variant="default" size="sm" />
        {showPurchases && (
          <Link href={PLAN_HREF} className={upsellClass}>
            {UPGRADE_TO_PRO_LABEL}
          </Link>
        )}
      </div>
    </div>
  );
}
