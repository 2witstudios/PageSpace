import type { AlertOperators } from './operator-alert'
import { describeError } from './describe-error'

export type PaidRequest = {
  slug: string
  name: string
  ownerEmail: string
  tier: string
  stripeCustomerId: string
  stripeSubscriptionId: string
}

export type PaidProvisioningDeps = {
  repo: { getTenantByStripeSubscription(subscriptionId: string): Promise<unknown> }
  provisioningEngine: { start(request: PaidRequest): Promise<{ tenantId: string; finished: Promise<unknown> }> }
  alertOperators: AlertOperators
}

type Log = {
  info(details: object, message: string): void
  error(details: object, message: string): void
}

/**
 * Provisions the tenant of a paid checkout. Both ways a payment reaches the control plane end here:
 * its own Stripe webhook, and apps/web's, which calls POST /api/tenants. Either may come first or twice.
 *
 * Resolves once the tenant and its payment are recorded, false if they already were. The provision then
 * runs on by itself. Rejects when nothing could be recorded. Operators are alerted of every failure.
 */
export async function provisionPaidTenant(
  { repo, provisioningEngine, alertOperators }: PaidProvisioningDeps,
  request: PaidRequest,
  log: Log
): Promise<boolean> {
  const { slug, stripeCustomerId, stripeSubscriptionId } = request
  const payment = { slug, stripeCustomerId, stripeSubscriptionId }

  // The record is enough: from then on the tenant is provisioned, or the sweep in
  // interrupted-provisions.ts finds that nobody is working on it and alerts.
  const alreadyRecorded = async () => Boolean(await repo.getTenantByStripeSubscription(stripeSubscriptionId))

  let provision: { tenantId: string; finished: Promise<unknown> }
  try {
    if (await alreadyRecorded()) {
      log.info(payment, 'payment already handled, skipping')
      return false
    }
    provision = await provisioningEngine.start(request)
  } catch (error) {
    // Another delivery of the same payment may have been first. When that cannot be told, the operators
    // still have to hear about the payment.
    if (await alreadyRecorded().catch(() => false)) return false
    log.error({ ...payment, error: describeError(error) }, 'could not create a paid tenant')
    alertOperators('A customer paid, but their tenant could not be created', payment)
    throw error
  }

  const { tenantId, finished } = provision
  finished.then(
    () => log.info({ ...payment, tenantId }, 'paid tenant provisioned'),
    (error) => {
      log.error({ ...payment, tenantId, error: describeError(error) }, 'provisioning after payment failed')
      alertOperators('A customer paid, but provisioning their tenant failed', { ...payment, tenantId })
    }
  )
  return true
}
