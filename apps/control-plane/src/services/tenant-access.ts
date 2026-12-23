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
  `.then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status) })` +
  `.catch((e) => { console.error(e.cause?.code ?? e.message); process.exit(1) })`

// Bounds the docker command itself; the limit above only covers the request inside the container
const HEALTH_ATTEMPT_MS = 15_000
const SQL_MS = 60_000

// psql fills in :'name' only in SQL it reads from stdin, not in -c. Terse errors leave out
// the DETAIL line, which can hold the row's values: these errors are stored and logged.
const RUN_SQL =
  'sql=$1; shift; printf %s "$sql" | ' +
  'psql -X -q -tA -v ON_ERROR_STOP=1 -v VERBOSITY=terse -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"'

/**
 * Reaches a tenant's web and database from inside its own containers. Its database is only on the
 * tenant's internal network, and the control plane need not be on any network that can name its web.
 */
export function createTenantAccess(deps: TenantAccessDeps) {
  const { executor, composePath, basePath, maxAttempts = 30, delayMs = 2000 } = deps

  function execIn(slug: string, service: string, command: string[], timeout?: number) {
    return executor.execFile(
      'docker',
      [
        'compose', '-p', `ps-${slug}`, '-f', composePath, '--env-file', `${basePath}/${slug}/.env`,
        'exec', '-T', service, ...command,
      ],
      { cwd: basePath, timeout }
    )
  }

  return {
    async pollHealth(slug: string): Promise<{ healthy: boolean; reason?: string }> {
      let reason = ''
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const { exitCode, stderr } = await execIn(slug, 'web', ['node', '-e', CHECK_HEALTH], HEALTH_ATTEMPT_MS)
        if (exitCode === 0) return { healthy: true }
        reason = stderr.trim().slice(-500) || `no answer (exit ${exitCode})`
        if (attempt < maxAttempts) await new Promise((resolve) => setTimeout(resolve, delayMs))
      }
      return { healthy: false, reason }
    },

    /** Runs SQL as the tenant's database owner. Write values as :'name', which psql quotes. */
    async runSql(slug: string, sql: string, values: Record<string, string>): Promise<string> {
      const variables = Object.entries(values).flatMap(([name, value]) => ['-v', `${name}=${value}`])
      const result = await execIn(slug, 'postgres', ['sh', '-c', RUN_SQL, 'sh', sql, ...variables], SQL_MS)
      if (result.exitCode !== 0) {
        throw new Error(`SQL in tenant "${slug}" failed (exit ${result.exitCode}): ${result.stderr}`)
      }
      return result.stdout.trim()
    },
  }
}
