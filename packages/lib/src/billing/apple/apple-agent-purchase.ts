/**
 * apple-agent-purchase — an App Store purchase Apple took from an AI agent account.
 *
 * An agent may not start one (apple-account refuses it the token every purchase needs), but one
 * Apple has already taken is still applied: money that moved is never dropped. A claimed agent
 * spends its owner's credits, not its own, so somebody has paid for credits that will not be
 * used. Only a person can put that right, so it opens an item on the admin Support page.
 */

import type { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { agentIdentities } from '@pagespace/db/schema/agent-identities';
import { contactSubmissions } from '@pagespace/db/schema/contact';
import { loggers } from '../../logging/logger-config';
import { agentSyntheticEmail } from '../../auth/agent/reserved-email';
import type { AppleTransactionFacts, AppleTransactionPlan } from './apple-core';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** `item_opened`: it is on the Support page. `item_failed`: it is not, so only the alert says so. */
export type AgentPurchaseReport = 'item_opened' | 'item_failed';

/**
 * Pure: whether a person must look at this payload. Real money only, and not once it is refunded.
 * A refusal counts when the agent is the buyer, or when nothing says who is: a credit pack bought
 * outside the app (an offer code) carries no account token. The rest are somebody else's purchase.
 */
export function agentPurchaseNeedsPerson(facts: AppleTransactionFacts, plan: AppleTransactionPlan): boolean {
  if (facts.environment !== 'Production' || facts.revocationDateMs !== null) return false;
  if (plan.kind !== 'refuse') return true;
  if (plan.reason === 'account_mismatch') return facts.appAccountToken === null;
  return plan.reason === 'unknown_product' || plan.reason === 'malformed';
}

/** One Support item per Apple transaction, however often it is posted or notified. */
const supportItemId = (transactionId: string): string => `app-store-agent-${transactionId}`;

/** Apple's price as it was charged, e.g. "11.99 USD". */
const priceOf = (facts: AppleTransactionFacts): string =>
  facts.priceMilliunits === null ? 'not stated by Apple' : `${(facts.priceMilliunits / 1000).toFixed(2)} ${facts.currency ?? ''}`.trim();

export interface AgentPurchase {
  agentId: string;
  facts: AppleTransactionFacts;
  plan: AppleTransactionPlan;
  /** Whether this transaction has put credit on the agent's own balance. */
  credited: boolean;
}

/**
 * Report the purchase to people: null when there is nothing (new) to tell. It runs in a savepoint,
 * so whatever goes wrong here undoes only the Support item and never the purchase.
 */
export async function reportAgentPurchase(tx: Tx, purchase: AgentPurchase): Promise<AgentPurchaseReport | null> {
  if (!agentPurchaseNeedsPerson(purchase.facts, purchase.plan)) return null;
  try {
    return (await tx.transaction((savepoint) => openItem(savepoint, purchase))) ? 'item_opened' : null;
  } catch (error) {
    loggers.api.error('Support item for an AI agent App Store purchase could not be opened', error instanceof Error ? error : undefined, {
      transactionId: purchase.facts.transactionId,
    });
    return 'item_failed';
  }
}

/** True when the item is new. */
async function openItem(tx: Tx, { agentId, facts, plan, credited }: AgentPurchase): Promise<boolean> {
  const [identity] = await tx
    .select({ ownerUserId: agentIdentities.ownerUserId })
    .from(agentIdentities)
    .where(eq(agentIdentities.userId, agentId))
    .limit(1);
  const opened = await tx
    .insert(contactSubmissions)
    .values({
      id: supportItemId(facts.transactionId),
      name: 'App Store purchase by an AI agent',
      email: agentSyntheticEmail(agentId),
      subject: 'An AI agent account bought something through the App Store',
      message: [
        plan.kind === 'refuse'
          ? `Apple took this purchase, but it could not be applied (${plan.reason}).`
          : credited
            ? 'Apple took this purchase and it was credited to the agent’s own balance. A claimed agent does not spend that balance.'
            : 'Apple took this purchase. It added no credit.',
        'Agents cannot buy through the App Store: check whether the buyer should be refunded, or whether a subscription should be cancelled.',
        `Agent: ${agentId}`,
        `Owner: ${identity?.ownerUserId ?? 'not claimed'}`,
        `Product: ${facts.productId}`,
        `Price: ${priceOf(facts)}`,
        `Apple transaction: ${facts.transactionId}`,
        `Original transaction: ${facts.originalTransactionId}`,
      ].join('\n'),
    })
    .onConflictDoNothing({ target: contactSubmissions.id })
    .returning({ id: contactSubmissions.id });
  return opened.length > 0;
}
