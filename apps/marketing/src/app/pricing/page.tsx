import Link from "next/link";
import { Check, X, Building2, ArrowRight, Clock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SiteNavbar } from "@/components/SiteNavbar";
import { SiteFooter } from "@/components/SiteFooter";
import { pageMetadata, APP_URL } from "@/lib/metadata";
import { creditsPhrase, formatDollars, planFacts, type PlanFacts } from "@/lib/credits";
import {
  TIERS as PLAN_ORDER,
  TIER_PLAN_LIMITS,
  STORAGE_ADDON,
  formatTierBytes,
  tierAllowsStorageAddon,
  type SubscriptionTier,
} from "@pagespace/lib/billing/subscription-tiers";
import { centsFromDollars } from "@pagespace/lib/billing/money-model";
import { isSandboxTierEligible } from "@pagespace/lib/billing/sandbox-eligibility";

export const metadata = pageMetadata.pricing;

// Extra storage on paid plans, from the one add-on table (blocks never change the per-file limit).
const STORAGE_ADDON_PHRASE = `Add ${formatTierBytes(STORAGE_ADDON.blockBytes, " ")} for ${formatDollars(centsFromDollars(STORAGE_ADDON.priceMonthlyUsd))}/month`;

/**
 * MON-2 / D-OW-17: this page prerenders once at `next build` time (inside the
 * Docker builder stage) and serves that static HTML. `creditsPhrase` /
 * `includedCreditsPhrase` derive from money-model's ratio, a literal in the
 * shared source with no runtime switch, so a static, unrevalidated prerender is
 * correct by construction: nothing at runtime could disagree with it.
 */

interface Plan {
  /**
   * MON-6 / SEAT-2: price, included credits, the top-up rate, and the org plan's
   * seat terms — every number from the tier table and money-model via planFacts,
   * the same source the in-app PlanCard reads.
   */
  facts: PlanFacts;
  description: string;
  cta: string;
  ctaVariant: "default" | "outline";
  highlight?: boolean;
  features: {
    storage: string;
    maxFileSize: string;
    monthlyCredits: string;
    models: string;
    buyMore: boolean;
    realtime: boolean;
    hierarchicalAgents: boolean;
    /** Where the plan runs code and a terminal (a Sprite VM an agent session works in). */
    sandbox: string;
    /** The same fact as a line on the plan's card. */
    sandboxLabel: string;
    prioritySupport: boolean;
  };
}

// Price and credit facts come from planFacts (money-model); storage and file size from the
// canonical TIER_PLAN_LIMITS table. No number on this page is typed in by hand.
const PLAN_COPY: Record<
  SubscriptionTier,
  Pick<Plan, "description" | "cta" | "ctaVariant" | "highlight"> & { models: string; prioritySupport: boolean }
> = {
  free: {
    description: "Perfect for getting started with AI-powered productivity",
    cta: "Get Started",
    ctaVariant: "outline",
    models: "Standard",
    prioritySupport: false,
  },
  pro: {
    description: "More AI power, more storage, and cloud sandboxes your agents can code in, beyond your Home environment",
    cta: "Upgrade to Pro",
    ctaVariant: "default",
    highlight: true,
    models: "Standard + Pro",
    prioritySupport: true,
  },
  business: {
    description: "For teams: an organization with seats, a shared credit pool, org-owned drives, and sandbox access for everyone",
    cta: "Start an organization",
    ctaVariant: "outline",
    models: "Standard + Pro",
    prioritySupport: true,
  },
};

const plans: Plan[] = PLAN_ORDER.map((tier) => {
  const limits = TIER_PLAN_LIMITS[tier];
  const copy = PLAN_COPY[tier];
  return {
    facts: planFacts(tier),
    description: copy.description,
    cta: copy.cta,
    ctaVariant: copy.ctaVariant,
    highlight: copy.highlight,
    features: {
      storage: formatTierBytes(limits.quotaBytes, " "),
      maxFileSize: formatTierBytes(limits.maxFileSize, " "),
      monthlyCredits: creditsPhrase(tier),
      models: copy.models,
      buyMore: true,
      realtime: true,
      hierarchicalAgents: true,
      // Derived from the same eligibility predicate that actually gates the
      // feature server-side (SANDBOX_ELIGIBLE_TIERS, in
      // packages/lib/src/billing/sandbox-eligibility.ts — NOT the plan-limits
      // table the rest of this file reads) — so this row can never drift out of
      // sync with what Free actually gets.
      //
      // The PURE tier predicate, deliberately, not the deployment-aware gate
      // `isSandboxAvailable`: this is the cloud PRICE LIST, and what it must
      // describe is what a tier buys, not what the process rendering it happens
      // to be configured as. Every tier runs code in its Home environment
      // (`services/drive-envs/home-env.ts`), so Free's row is that one machine.
      sandbox: isSandboxTierEligible(tier) ? "Any cloud sandbox or environment" : "Your Home environment",
      sandboxLabel: isSandboxTierEligible(tier)
        ? "Run code and use a terminal in any cloud sandbox or environment"
        : "Run code and use a terminal in your Home environment",
      prioritySupport: copy.prioritySupport,
    },
  };
});

export default function PricingPage() {
  return (
    <div className="min-h-screen bg-background">
      <SiteNavbar />

      {/* Hero */}
      <section className="py-16 md:py-24">
        <div className="container mx-auto px-4 md:px-6">
          <div className="mx-auto max-w-3xl text-center">
            <h1 className="text-4xl font-bold tracking-tight sm:text-5xl md:text-6xl mb-6">
              Simple, transparent pricing
            </h1>
            <p className="text-lg text-muted-foreground mb-4">
              Every plan includes credits that meter your AI usage: a
              one-time starter grant on Free, a monthly allowance on paid
              plans. Run low? Buy more anytime. No hidden fees.
            </p>
            <p className="text-sm text-muted-foreground">
              No credit card required for the Free plan.
            </p>
          </div>
        </div>
      </section>

      {/* Pricing Cards */}
      <section className="pb-16 md:pb-24">
        <div className="container mx-auto px-4 md:px-6">
          <div className="grid gap-6 lg:grid-cols-3 max-w-6xl mx-auto">
            {plans.map((plan) => (
              <div
                key={plan.facts.tier}
                data-testid="plan-card"
                data-tier={plan.facts.tier}
                className={`rounded-2xl border p-6 flex flex-col ${
                  plan.highlight
                    ? "border-primary bg-primary/5 relative"
                    : "border-border bg-card"
                }`}
              >
                {plan.highlight && (
                  <div className="absolute -top-3 left-1/2 -translate-x-1/2 px-3 py-1 bg-cta text-cta-foreground text-xs font-medium rounded-full">
                    Most Popular
                  </div>
                )}
                <div>
                  <h3 className="text-lg font-semibold">{plan.facts.name}</h3>
                  <div className="flex items-baseline gap-1 mt-2">
                    <span className="text-4xl font-bold tracking-tight" data-testid="plan-price">{plan.facts.price}</span>
                    {plan.facts.period && (
                      <span className="text-muted-foreground" data-testid="plan-period">{plan.facts.period}</span>
                    )}
                  </div>
                  <p className="text-sm text-muted-foreground mt-3 min-h-[2.5rem]">{plan.description}</p>
                </div>

                <div className="flex-1 space-y-6 mt-6">
                  {/* MON-6: price (above), included credits, and the top-up rate are three separate facts. */}
                  <dl className="divide-y divide-border rounded-xl border border-border text-sm">
                    <div className="flex items-start justify-between gap-4 px-4 py-3">
                      <dt className="text-muted-foreground shrink-0">Included</dt>
                      <dd className="font-medium text-right" data-testid="plan-included-credits">{plan.facts.includedCredits}</dd>
                    </div>
                    <div className="flex items-start justify-between gap-4 px-4 py-3">
                      <dt className="text-muted-foreground shrink-0">Top up</dt>
                      <dd className="font-medium text-right" data-testid="plan-topup-rate">{plan.facts.topUpRate}</dd>
                    </div>
                    <div className="flex items-start justify-between gap-4 px-4 py-3">
                      <dt className="text-muted-foreground shrink-0">Storage</dt>
                      <dd className="font-medium text-right">
                        {plan.features.storage}
                        {tierAllowsStorageAddon(plan.facts.tier) && (
                          <span className="block text-xs font-normal text-muted-foreground" data-testid="plan-storage-addon">
                            {STORAGE_ADDON_PHRASE}
                          </span>
                        )}
                      </dd>
                    </div>
                    <div className="flex items-start justify-between gap-4 px-4 py-3">
                      <dt className="text-muted-foreground shrink-0">Largest file</dt>
                      <dd className="font-medium text-right">{plan.features.maxFileSize}</dd>
                    </div>
                    <div className="flex items-start justify-between gap-4 px-4 py-3">
                      <dt className="text-muted-foreground shrink-0">Models</dt>
                      <dd className="font-medium text-right">{plan.features.models}</dd>
                    </div>
                  </dl>

                  <ul className="space-y-2.5 text-sm">
                    {[
                      { key: "sandbox", label: plan.features.sandboxLabel, value: true },
                      { key: "buyMore", label: "Buy more credits anytime", value: plan.features.buyMore },
                      { key: "realtime", label: "Real-time collaboration", value: plan.features.realtime },
                      { key: "hierarchicalAgents", label: "Hierarchical AI agents", value: plan.features.hierarchicalAgents },
                      { key: "prioritySupport", label: "Priority support", value: plan.features.prioritySupport },
                    ].map((feature) => (
                      <li key={feature.key} className="flex items-start gap-2.5">
                        {feature.value ? (
                          <Check className="h-4 w-4 mt-0.5 text-green-500 flex-shrink-0" />
                        ) : (
                          <X className="h-4 w-4 mt-0.5 text-muted-foreground/50 flex-shrink-0" />
                        )}
                        <span className={feature.value ? "" : "text-muted-foreground/50"}>
                          {feature.label}
                        </span>
                      </li>
                    ))}
                  </ul>

                  {/* SEAT-2: Business is the org plan; A-7 / D-OW-30: no org trial, card at checkout. */}
                  {plan.facts.org && (
                    <div className="rounded-xl bg-muted/60 p-4">
                      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-3">Team terms</p>
                      <dl className="space-y-3 text-sm">
                        <div>
                          <dt className="text-muted-foreground">Seats</dt>
                          <dd className="font-medium mt-0.5" data-testid="plan-seats">{plan.facts.org.seatTerms}</dd>
                        </div>
                        <div>
                          <dt className="text-muted-foreground">Extra seat credits</dt>
                          <dd className="font-medium mt-0.5" data-testid="plan-seat-credits">{plan.facts.org.extraSeatCredits}</dd>
                        </div>
                        <div>
                          <dt className="text-muted-foreground">Checkout</dt>
                          <dd className="font-medium mt-0.5" data-testid="plan-checkout">{plan.facts.org.checkout}</dd>
                        </div>
                      </dl>
                    </div>
                  )}
                </div>

                <Button
                  className="w-full mt-6"
                  variant={plan.ctaVariant}
                  asChild
                >
                  <a href={`${APP_URL}/auth/signup`} data-testid="plan-cta">{plan.cta}</a>
                </Button>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Feature Comparison Table */}
      <section className="py-16 md:py-24 bg-muted/30">
        <div className="container mx-auto px-4 md:px-6">
          <h2 className="text-2xl font-bold text-center mb-12">Full Feature Comparison</h2>

          <div className="max-w-5xl mx-auto overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr>
                  <th className="text-left p-4 border-b border-border font-medium">Feature</th>
                  {plans.map((plan) => (
                    <th
                      key={plan.facts.tier}
                      className={`text-center p-4 border-b font-medium ${
                        plan.highlight ? "bg-primary/5 border-primary/20" : "border-border"
                      }`}
                    >
                      {plan.facts.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[
                  { key: "storage", label: "Storage" },
                  { key: "maxFileSize", label: "Largest file" },
                  { key: "monthlyCredits", label: "Credits" },
                  { key: "models", label: "Model access" },
                  { key: "sandbox", label: "Run code and use a terminal" },
                  { key: "buyMore", label: "Buy more credits anytime" },
                  { key: "realtime", label: "Real-time Collaboration" },
                  { key: "hierarchicalAgents", label: "Hierarchical AI Agents" },
                  { key: "prioritySupport", label: "Priority Support" },
                ].map((row) => (
                  <tr key={row.key} className="hover:bg-muted/50">
                    <td className="p-4 border-b border-border">
                      {row.label}
                    </td>
                    {plans.map((plan) => {
                      const value = plan.features[row.key as keyof typeof plan.features];
                      return (
                        <td
                          key={plan.facts.tier}
                          className={`text-center p-4 border-b ${
                            plan.highlight ? "bg-primary/5 border-primary/20" : "border-border"
                          }`}
                        >
                          {typeof value === "boolean" ? (
                            value ? (
                              <Check className="h-5 w-5 text-green-500 mx-auto" />
                            ) : (
                              <X className="h-5 w-5 text-muted-foreground/30 mx-auto" />
                            )
                          ) : (
                            <span className="font-medium">{value}</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Enterprise Section */}
      <section id="enterprise" className="py-16 md:py-24">
        <div className="container mx-auto px-4 md:px-6">
          <div className="max-w-4xl mx-auto">
            <div className="rounded-2xl border border-border bg-card p-8 md:p-12">
              <div className="flex flex-col md:flex-row items-start md:items-center gap-8">
                <div className="flex-1">
                  <div className="flex items-center gap-3 mb-4">
                    <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10">
                      <Building2 className="h-6 w-6 text-primary" />
                    </div>
                    <h2 className="text-2xl font-bold">Enterprise</h2>
                  </div>
                  <p className="text-muted-foreground mb-4">
                    Need custom limits, advanced security, or dedicated support?
                    We&#39;ll work with you to create a plan that fits your organization.
                  </p>
                  <ul className="space-y-2 text-sm text-muted-foreground">
                    <li className="flex items-center gap-2">
                      <Check className="h-4 w-4 text-green-500" />
                      Custom storage and credit allowances
                    </li>
                    <li className="flex items-center gap-2">
                      <Clock className="h-4 w-4" aria-hidden="true" />
                      SSO with SAML/OIDC (planned, not available yet)
                    </li>
                    <li className="flex items-center gap-2">
                      <Check className="h-4 w-4 text-green-500" />
                      Advanced admin controls
                    </li>
                    <li className="flex items-center gap-2">
                      <Check className="h-4 w-4 text-green-500" />
                      Dedicated account manager
                    </li>
                    <li className="flex items-center gap-2">
                      <Check className="h-4 w-4 text-green-500" />
                      99.9% SLA
                    </li>
                  </ul>
                </div>
                <div className="flex-shrink-0">
                  <Button size="lg" asChild>
                    <Link href="/contact">
                      Contact Sales
                      <ArrowRight className="ml-2 h-4 w-4" />
                    </Link>
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* FAQ Preview */}
      <section className="py-16 md:py-24 bg-muted/30">
        <div className="container mx-auto px-4 md:px-6">
          <div className="max-w-3xl mx-auto text-center">
            <h2 className="text-2xl font-bold mb-4">Questions?</h2>
            <p className="text-muted-foreground mb-6">
              Check our FAQ for answers to common questions about pricing, billing, and features.
            </p>
            <Button variant="outline" asChild>
              <Link href="/faq">
                View FAQ
                <ArrowRight className="ml-2 h-4 w-4" />
              </Link>
            </Button>
          </div>
        </div>
      </section>

      <SiteFooter />
    </div>
  );
}
