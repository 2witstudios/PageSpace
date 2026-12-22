type Env = Readonly<Record<string, string | undefined>>

const NAME = 'TENANT_SENTRY_DSN'

function fromEnvFile(content: string): string | undefined {
  const value = content.match(new RegExp(`^${NAME}=(.*)$`, 'm'))?.[1]
  return value?.trim().replace(/^(["'])(.*)\1$/, '$2')
}

/**
 * Refuses to start or upgrade a tenant that has no Sentry DSN, because its web, realtime and
 * processor would not start. Reads it as docker compose does: this process's environment first,
 * then the tenant's .env. The compose file does not require it, so backups, logs and down work
 * without it. The control plane's own SENTRY_DSN is never used for a tenant.
 */
export function requireTenantSentryDsn(env: Env, envFile = ''): void {
  if ((env[NAME] ?? fromEnvFile(envFile) ?? '').trim() === '') {
    throw new Error(`${NAME} is not set: a tenant's web, realtime and processor do not start without it. See infrastructure/UPGRADE.md`)
  }
}
