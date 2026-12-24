import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { sweepInterruptedProvisions } from '../interrupted-provisions'

function makeDeps() {
  return {
    repo: {
      refreshProvisions: vi.fn().mockResolvedValue(undefined),
      failStaleProvision: vi.fn().mockResolvedValue(true),
      findStaleProvisions: vi.fn().mockResolvedValue([
        { id: 't1', slug: 'paid', stripeSubscriptionId: 'sub_1' },
        { id: 't2', slug: 'by-hand', stripeSubscriptionId: null },
      ]),
      recordEvent: vi.fn().mockResolvedValue(undefined),
    },
    provisioningEngine: { provisioningSlugs: () => ['running-here'] },
    alertOperators: vi.fn(),
  }
}

describe('sweepInterruptedProvisions', () => {
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })
  afterEach(() => { vi.restoreAllMocks() })

  test('given tenants nobody is working on, should refresh its own first and alert about each', async () => {
    const deps = makeDeps()

    await sweepInterruptedProvisions(deps)

    expect(deps.repo.refreshProvisions).toHaveBeenCalledWith(['running-here'])
    expect(deps.repo.refreshProvisions.mock.invocationCallOrder[0])
      .toBeLessThan(deps.repo.findStaleProvisions.mock.invocationCallOrder[0])
    expect(deps.alertOperators).toHaveBeenCalledTimes(2)
    expect(deps.alertOperators).toHaveBeenCalledWith(expect.any(String), {
      slug: 'paid', tenantId: 't1', stripeSubscriptionId: 'sub_1',
    })
  })

  test('given its own tenants cannot be refreshed, should not mark any and not throw', async () => {
    const deps = makeDeps()
    deps.repo.refreshProvisions.mockRejectedValue(new Error('db down'))

    await sweepInterruptedProvisions(deps)

    expect(deps.repo.findStaleProvisions).not.toHaveBeenCalled()
  })

  test('given a tenant cannot be marked failed, should have alerted already', async () => {
    const deps = makeDeps()
    deps.repo.failStaleProvision.mockRejectedValue(new Error('connection reset'))

    await sweepInterruptedProvisions(deps)

    expect(deps.alertOperators).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ slug: 'paid' }))
  })

  test('given a tenant is no longer stale when it is marked, should not record a failure for it', async () => {
    const deps = makeDeps()
    deps.repo.failStaleProvision.mockResolvedValueOnce(false)

    await sweepInterruptedProvisions(deps)

    expect(deps.repo.recordEvent.mock.calls.map(([id]) => id)).toEqual(['t2'])
  })

  test('given one event cannot be recorded, should still alert about the next tenant', async () => {
    const deps = makeDeps()
    deps.repo.recordEvent.mockRejectedValueOnce(new Error('db blip'))

    await sweepInterruptedProvisions(deps)

    expect(deps.alertOperators).toHaveBeenCalledTimes(2)
  })
})
