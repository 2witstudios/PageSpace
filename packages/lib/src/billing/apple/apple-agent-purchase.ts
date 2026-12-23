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
import { agentSyntheticEmail } from '../../auth/agent/reserved-email';
import type { AppleTransactionFacts, AppleTransactionPlan } from './apple-core';

type Executor = Pick<typeof db, 'select' | 'insert'>;

/**
 * Pure: whether a person must look at this payload. Real money only, and not once it is refunded.
 * A refusal counts when the agent is the buyer: the other refusals are somebody else's purchase.
 */
export function agentPurchaseNeedsPerson(facts: AppleTransactionFacts, plan: AppleTransactionPlan): boolean {
  if (facts.environment !== 'Production' || facts.revocationDateMs !== null) return false;
  return plan.kind !== 'refuse' || plan.reason === 'unknown_product' || plan.reason === 'malformed';
}

/** One Support item per Apple transaction, however often it is posted or notified. */
const supportItemId = (transactionId: string): string => `app-store-agent-${transactionId}`;

/** Open the Support item inside the purchase's own transaction; true when it is new. */
export async function openAgentPurchaseItem(tx: Executor, agentId: string, facts: AppleTransactionFacts, plan: AppleTransactionPlan): Promise<boolean> {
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
      subject: 'An AI agent account was charged through the App Store',
      message: [
        plan.kind === 'refuse'
          ? `Apple took this purchase, but it could not be applied (${plan.reason}).`
          : 'Apple took this purchase and it was credited to the agent’s own balance. A claimed agent does not spend that balance.',
        'Agents cannot buy through the App Store: check whether the buyer should be refunded, or whether a subscription should be cancelled.',
        `Agent: ${agentId}`,
        `Owner: ${identity?.ownerUserId ?? 'not claimed'}`,
        `Product: ${facts.productId}`,
        `Apple transaction: ${facts.transactionId}`,
        `Original transaction: ${facts.originalTransactionId}`,
      ].join('\n'),
    })
    .onConflictDoNothing({ target: contactSubmissions.id })
    .returning({ id: contactSubmissions.id });
  return opened.length > 0;
}
