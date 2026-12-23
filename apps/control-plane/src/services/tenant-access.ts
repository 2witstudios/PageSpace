import type { ShellExecutor } from './shell-executor'

export type TenantAccessDeps = {
  executor: ShellExecutor
  composePath: string
  basePath: string
  maxAttempts?: number
  delayMs?: number
}

const CHECK_HEALTH =
  `fetch('http://127.0.0.1:3000/api/health', { signal: AbortSignal.timeout(5000) })` +
  `.then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))`

// psql fills in :'name' only in SQL it reads from stdin, not in -c
const RUN_SQL =
  'sql=$1; shift; printf %s "$sql" | ' +
  'psql -X -q -tA -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"'

/**
 * Reaches a tenant's web and database from inside its own containers. Nothing outside the tenant's
 * internal network can open its database, and no name for its web service exists outside it either.
 */
export function createTenantAccess(deps: TenantAccessDeps) {
  const { executor, composePath, basePath, maxAttempts = 30, delayMs = 2000 } = deps

  function execIn(slug: string, service: string, command: string[]) {
    return executor.execFile(
      'docker',
      [
        'compose', '-p', `ps-${slug}`, '-f', composePath, '--env-file', `${basePath}/${slug}/.env`,
        'exec', '-T', service, ...command,
      ],
      { cwd: basePath }
    )
  }

  return {
    async pollHealth(slug: string): Promise<{ healthy: boolean }> {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const { exitCode } = await execIn(slug, 'web', ['node', '-e', CHECK_HEALTH])
        if (exitCode === 0) return { healthy: true }
        if (attempt < maxAttempts) await new Promise((resolve) => setTimeout(resolve, delayMs))
      }
      return { healthy: false }
    },

    /** Runs SQL as the tenant's database owner. Write values as :'name', which psql quotes. */
    async runSql(slug: string, sql: string, values: Record<string, string>): Promise<string> {
      const variables = Object.entries(values).flatMap(([name, value]) => ['-v', `${name}=${value}`])
      const result = await execIn(slug, 'postgres', ['sh', '-c', RUN_SQL, 'sh', sql, ...variables])
      if (result.exitCode !== 0) {
        throw new Error(`SQL in tenant "${slug}" failed (exit ${result.exitCode}): ${result.stderr}`)
      }
      return result.stdout.trim()
    },
  }
}
