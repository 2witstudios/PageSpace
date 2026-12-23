import { describe, test, expect, vi, beforeEach } from 'vitest'

type Processor = (event: Record<string, unknown>) => Record<string, unknown>
const { captureMessage, processors } = vi.hoisted(() => ({ captureMessage: vi.fn(), processors: [] as Processor[] }))
vi.mock('@sentry/node', () => ({
  captureMessage,
  withScope: (run: (scope: unknown) => void) => run({ addEventProcessor: (p: Processor) => processors.push(p) }),
}))

import { alertOperators } from '../operator-alert'

describe('alertOperators', () => {
  beforeEach(() => {
    captureMessage.mockReset()
  })

  test('given two customers paid for the same slug, should raise two separate issues', () => {
    alertOperators('paid, no tenant', { slug: 'acme', stripeSubscriptionId: 'sub_1' })
    alertOperators('paid, no tenant', { slug: 'acme', stripeSubscriptionId: 'sub_2' })

    const [first, second] = captureMessage.mock.calls.map(([, context]) => context)
    expect(first).toMatchObject({ level: 'fatal', extra: { slug: 'acme' } })
    expect(first.fingerprint).not.toEqual(second.fingerprint)
  })

  test('given the alert is raised while handling a request, should not send that request along', () => {
    alertOperators('paid, no tenant', { slug: 'acme' })

    const sent = processors.at(-1)?.({
      message: 'paid, no tenant',
      request: { data: '{"customer_email":"owner@acme.com"}' },
      breadcrumbs: [{ message: 'owner@acme.com' }],
    })
    expect(sent).toEqual({ message: 'paid, no tenant' })
  })

  test('given Sentry throws, should log instead of throwing', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    captureMessage.mockImplementation(() => { throw new Error('no client') })

    expect(() => alertOperators('paid, no tenant', { slug: 'acme' })).not.toThrow()
    expect(log).toHaveBeenCalled()
    log.mockRestore()
  })
})
