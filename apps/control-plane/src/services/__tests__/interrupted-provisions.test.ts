import { describe, test, expect, vi } from 'vitest'
import { failInterruptedProvisions } from '../interrupted-provisions'

function makeDeps() {
  return {
    repo: {
      listTenants: vi.fn().mockResolvedValue([
        { id: 't1', slug: 'paid', stripeSubscriptionId: 'sub_1' },
        { id: 't2', slug: 'by-hand', stripeSubscriptionId: null },
        { id: 't3', slug: 'running-here', stripeSubscriptionId: 'sub_3' },
      ]),
      updateTenantStatus: vi.fn().mockResolvedValue({}),
      recordEvent: vi.fn().mockResolvedValue(undefined),
    },
    provisioningEngine: { isProvisioning: (slug: string) => slug === 'running-here' },
    alertOperators: vi.fn(),
  }
}

describe('failInterruptedProvisions', () => {
  test('given tenants a restart cut off, should alert about each and mark it failed, but not one this process is provisioning', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const deps = makeDeps()

    await failInterruptedProvisions(deps)

    expect(deps.repo.listTenants).toHaveBeenCalledWith(expect.objectContaining({ status: 'provisioning' }))
    expect(deps.alertOperators).toHaveBeenCalledWith(expect.any(String), {
      slug: 'paid', tenantId: 't1', stripeSubscriptionId: 'sub_1',
    })
    expect(deps.alertOperators).toHaveBeenCalledTimes(2)
    expect(deps.repo.updateTenantStatus.mock.calls).toEqual([['t1', 'failed'], ['t2', 'failed']])
    log.mockRestore()
  })

  test('given one tenant cannot be updated, should still handle the next', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const deps = makeDeps()
    deps.repo.updateTenantStatus.mockRejectedValueOnce(new Error('db blip'))

    await failInterruptedProvisions(deps)

    expect(deps.alertOperators).toHaveBeenCalledTimes(2)
    expect(deps.repo.recordEvent).toHaveBeenCalledWith('t2', 'provisioning_failed', { step: 'interrupted' })
    log.mockRestore()
  })
})
