import { test, expect, vi } from 'vitest'

const { captureMessage, addEventProcessor } = vi.hoisted(() => ({ captureMessage: vi.fn(), addEventProcessor: vi.fn() }))
vi.mock('@sentry/node', () => ({
  captureMessage,
  withScope: (run: (scope: unknown) => void) => run({ addEventProcessor }),
}))

import { alertOperators } from '../operator-alert'
import { withoutRequest } from '@pagespace/lib/observability/operator-alert'

test('given an alert, should send it to Sentry without the request being handled', () => {
  alertOperators('paid, no tenant', { slug: 'acme' })

  expect(addEventProcessor).toHaveBeenCalledWith(withoutRequest)
  expect(captureMessage).toHaveBeenCalledWith('paid, no tenant', expect.objectContaining({ level: 'fatal' }))
})
