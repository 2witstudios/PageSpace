import { afterEach, describe, expect, it, vi } from 'vitest'
import { createShellExecutor } from '../shell-executor'

describe("the control plane's SENTRY_DSN", () => {
  afterEach(() => vi.unstubAllEnvs())

  // Compose and generate-tenant-env.sh read it from there, which is how a tenant gets it (IMX-3.11)
  it.each([
    ['a command', {}],
    ['an upgrade, which adds IMAGE_TAG to the environment', { env: { IMAGE_TAG: 'v2' } }],
  ])('given %s the control plane runs for a tenant, should be in its environment', async (_given, options) => {
    vi.stubEnv('SENTRY_DSN', 'https://ours@sentry.test/1')
    const result = await createShellExecutor().exec('printenv SENTRY_DSN', { timeout: 5000, ...options })
    expect(result.stdout.trim()).toBe('https://ours@sentry.test/1')
  })
})
