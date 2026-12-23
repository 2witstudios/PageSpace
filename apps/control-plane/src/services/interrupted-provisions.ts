import type { AlertOperators } from './operator-alert'

type InterruptedTenant = { id: string; slug: string; stripeSubscriptionId?: string | null }

type InterruptedProvisionsDeps = {
  repo: {
    listTenants(options: { status: 'provisioning'; limit: number }): Promise<InterruptedTenant[]>
    updateTenantStatus(id: string, status: 'failed'): Promise<unknown>
    recordEvent(tenantId: string, eventType: string, metadata?: unknown): Promise<void>
  }
  alertOperators: AlertOperators
}

/**
 * Run at startup, before any request. A provision lives in the control plane's process, so a tenant
 * still `provisioning` now was cut off by a restart and nothing will finish it. Marking it failed lets
 * it be deleted, which also removes whatever Docker holds for it.
 */
export async function failInterruptedProvisions({ repo, alertOperators }: InterruptedProvisionsDeps): Promise<void> {
  const interrupted = await repo.listTenants({ status: 'provisioning', limit: 1000 })

  for (const tenant of interrupted) {
    const details = {
      slug: tenant.slug,
      tenantId: tenant.id,
      stripeSubscriptionId: tenant.stripeSubscriptionId ?? undefined,
    }
    console.error('Provisioning was cut off by a restart of the control plane:', details)
    alertOperators('Provisioning a tenant was cut off by a restart of the control plane', details)
    try {
      await repo.updateTenantStatus(tenant.id, 'failed')
      await repo.recordEvent(tenant.id, 'provisioning_failed', { step: 'interrupted' })
    } catch (error) {
      console.error(`Could not mark the interrupted tenant "${tenant.slug}" as failed:`, error)
    }
  }
}
