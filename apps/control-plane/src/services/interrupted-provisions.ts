import type { AlertOperators } from './operator-alert'
import { describeError } from './describe-error'

export type InterruptedProvisionsDeps = {
  repo: {
    refreshProvisions(slugs: string[]): Promise<void>
    findStaleProvisions(): Promise<Array<{ id: string; slug: string; stripeSubscriptionId: string | null }>>
    failStaleProvision(id: string): Promise<boolean>
    recordEvent(tenantId: string, eventType: string, metadata?: unknown): Promise<void>
  }
  provisioningEngine: { provisioningSlugs(): string[] }
  alertOperators: AlertOperators
}

/**
 * One round of finding tenants that are `provisioning` with nobody working on them, because a restart
 * cut their provision off or because the reply to saving their record was lost. They are marked failed,
 * so that they can be deleted together with whatever Docker holds for them, and reported.
 *
 * Every control plane keeps refreshing the tenants it is provisioning, so during a deploy the old and
 * the new one leave each other's alone. Its own come first: when that fails, nothing is marked.
 */
export async function sweepInterruptedProvisions(
  { repo, provisioningEngine, alertOperators }: InterruptedProvisionsDeps
): Promise<void> {
  try {
    await repo.refreshProvisions(provisioningEngine.provisioningSlugs())

    for (const { id, slug, stripeSubscriptionId } of await repo.findStaleProvisions()) {
      const details = { slug, tenantId: id, stripeSubscriptionId: stripeSubscriptionId ?? undefined }
      console.error('Provisioning was cut off, nobody is working on it:', details)
      alertOperators('Provisioning a tenant was cut off, most likely by a restart of the control plane', details)
      // After the alert: once it is marked failed, no later round finds it. Alerting twice is harmless,
      // since both land in the same Sentry issue.
      if (!(await repo.failStaleProvision(id))) continue
      try {
        await repo.recordEvent(id, 'provisioning_failed', { step: 'interrupted' })
      } catch (error) {
        console.error(`Could not record the interrupted provision of tenant "${slug}":`, describeError(error))
      }
    }
  } catch (error) {
    console.error('Could not look for provisions that were cut off:', describeError(error))
  }
}
