import { describe, test, expect } from 'vitest'
import { requireTenantSentryDsn } from '../tenant-sentry-dsn'

const DSN = 'https://tenant.test/1'

describe('requireTenantSentryDsn', () => {
  test.each([
    ['the blank line the generator writes, then an appended value', {}, `TENANT_SENTRY_DSN=\nX=1\nTENANT_SENTRY_DSN=${DSN}\n`],
    ['a quoted value', {}, `TENANT_SENTRY_DSN="${DSN}"`],
    ['only the environment', { TENANT_SENTRY_DSN: DSN }, ''],
  ])('given %s, should accept it', (_given, env, file) => {
    expect(() => requireTenantSentryDsn(env, file)).not.toThrow()
  })

  test.each([
    ['nothing', {}, ''],
    ['a value, then a blank line, which Compose reads last', {}, `TENANT_SENTRY_DSN=${DSN}\nTENANT_SENTRY_DSN=\n`],
    ['quotes around nothing', {}, 'TENANT_SENTRY_DSN=""'],
    ['a commented value', {}, `# TENANT_SENTRY_DSN=${DSN}`],
    ['a blank in the environment, which Compose prefers', { TENANT_SENTRY_DSN: '' }, `TENANT_SENTRY_DSN=${DSN}`],
    ["only the control plane's SENTRY_DSN", { SENTRY_DSN: DSN }, `SENTRY_DSN=${DSN}`],
  ])('given %s, should refuse by name', (_given, env, file) => {
    expect(() => requireTenantSentryDsn(env, file)).toThrow('TENANT_SENTRY_DSN')
  })
})
