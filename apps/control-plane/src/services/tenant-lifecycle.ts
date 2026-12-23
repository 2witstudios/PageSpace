import type { ShellExecutor, ExecOptions, ExecResult } from './shell-executor'
import type { Tenant, TenantRepo } from './types'
import { canTransition, type TenantStatus } from '../validation/status-transitions'
import { validateSlug } from '../validation/tenant-validation'

export type LifecycleDeps = {
  repo: TenantRepo
  executor: ShellExecutor
  pollHealth: (slug: string) => Promise<{ healthy: boolean }>
  composePath: string
  basePath: string
}

const APP_SERVICES = ['web', 'realtime', 'processor', 'cron']

const RUN_MIGRATE = 'run --rm -T migrate'

// Migration 0411 stops, changing nothing, when an assistant session's owner has no Home drive.
// Keep both constants in step with infrastructure/scripts/tenant-stack.sh.
const MISSING_HOME_DRIVES = 'agent_workspaces drive backfill (0411)'

// The remedy from infrastructure/UPGRADE.md. Without the key the script exits 0 but writes
// activity-log entries that cannot be corrected, so it must not start.
const RUN_HOME_DRIVE_BACKFILL =
  `${RUN_MIGRATE} sh -c '[ -n "$ENCRYPTION_KEY" ] || ` +
  `{ echo "ENCRYPTION_KEY does not reach the migrate service: update docker-compose.tenant.yml and check .env" >&2; exit 1; }; ` +
  `exec bun scripts/backfill-imago-agents.ts'`

const MAX_OUTPUT_CHARS = 4000

/** An upgrade that stopped part-way. The message holds command output; publicMessage is safe for API callers. */
export class UpgradeError extends Error {
  readonly publicMessage: string

  constructor(readonly step: string, cause: Error, servicesUntouched: boolean) {
    super(cause.message)
    this.publicMessage = servicesUntouched
      ? `Upgrade stopped at ${step}. No service was recreated, so what was running still is.`
      : `Upgrade stopped at ${step}. The tenant may be running a mix of old and new services.`
  }
}

export function createTenantLifecycle(deps: LifecycleDeps) {
  const { repo, executor, pollHealth, composePath, basePath } = deps

  async function requireTenant(slug: string): Promise<Tenant> {
    const slugResult = validateSlug(slug)
    if (!slugResult.valid) {
      throw new Error(`Invalid slug: "${slug}"`)
    }
    const tenant = await repo.getTenantBySlug(slug)
    if (!tenant) throw new Error(`Tenant "${slug}" not found`)
    return tenant
  }

  function requireTransition(tenant: Tenant, to: TenantStatus) {
    if (!canTransition(tenant.status, to)) {
      throw new Error(`Cannot transition from ${tenant.status} to ${to}`)
    }
  }

  function composeCmd(slug: string, action: string): string {
    return `docker compose -p ps-${slug} -f ${composePath} --env-file ${basePath}/${slug}/.env ${action}`
  }

  async function execOrFail(command: string, step: string, options?: ExecOptions): Promise<ExecResult> {
    const result = await executor.exec(command, options)
    if (result.exitCode !== 0) {
      throw new Error(`${step} failed (exit ${result.exitCode}): ${result.stderr}`)
    }
    return result
  }

  /** Bun prints a failing script's error on stdout, not stderr, so both are kept. */
  async function runInMigrate(slug: string, action: string, options: ExecOptions) {
    const { exitCode, stdout, stderr } = await executor.exec(composeCmd(slug, action), options)
    return { exitCode, output: `${stderr}\n${stdout}`.trim() }
  }

  async function migrateDatabase(slug: string, options: ExecOptions): Promise<void> {
    let step = 'upgrade-migrate'
    let result = await runInMigrate(slug, RUN_MIGRATE, options)

    if (result.exitCode !== 0 && result.output.includes(MISSING_HOME_DRIVES)) {
      step = 'upgrade-backfill-home-drives'
      result = await runInMigrate(slug, RUN_HOME_DRIVE_BACKFILL, options)
      if (result.exitCode === 0) {
        step = 'upgrade-migrate'
        result = await runInMigrate(slug, RUN_MIGRATE, options)
      }
    }

    if (result.exitCode !== 0) {
      throw new Error(`${step} failed (exit ${result.exitCode}): ${result.output.slice(-MAX_OUTPUT_CHARS)}`)
    }
  }

  return {
    async suspend(slug: string) {
      const tenant = await requireTenant(slug)
      requireTransition(tenant, 'suspended')

      const services = APP_SERVICES.join(' ')
      await execOrFail(
        composeCmd(slug, `stop ${services}`),
        'suspend',
        { cwd: basePath }
      )

      await repo.updateTenantStatus(tenant.id, 'suspended')
      await repo.recordEvent(tenant.id, 'suspended', { slug })
    },

    async resume(slug: string) {
      const tenant = await requireTenant(slug)
      requireTransition(tenant, 'active')

      const services = APP_SERVICES.join(' ')
      await execOrFail(
        composeCmd(slug, `start ${services}`),
        'resume',
        { cwd: basePath }
      )

      const healthResult = await pollHealth(slug)
      if (!healthResult.healthy) {
        throw new Error(`Resume failed: services not healthy after starting`)
      }
      await repo.updateTenantStatus(tenant.id, 'active')
      await repo.recordEvent(tenant.id, 'resumed', { slug })
    },

    async upgrade(slug: string, imageTag: string) {
      const tenant = await requireTenant(slug)
      const options = { cwd: basePath, env: { IMAGE_TAG: imageTag } }
      let step = 'pull'

      try {
        // migrate too: `run` uses a cached image if the tag already exists on this host
        await execOrFail(composeCmd(slug, 'pull migrate web realtime processor cron'), 'upgrade-pull', options)

        step = 'migrate'
        await migrateDatabase(slug, options)

        for (const service of ['processor', 'web', 'realtime', 'cron']) {
          step = `recreate-${service}`
          await execOrFail(composeCmd(slug, `up -d --no-deps ${service}`), `upgrade-recreate-${service}`, options)
        }
      } catch (error) {
        const failure = new UpgradeError(step, error as Error, step === 'pull' || step === 'migrate')
        try {
          await repo.recordEvent(tenant.id, 'upgrade_failed', { slug, imageTag, step, error: failure.message })
        } catch (recordError) {
          console.error(`Could not record the failed upgrade of tenant "${slug}":`, recordError)
        }
        throw failure
      }

      await repo.recordEvent(tenant.id, 'upgraded', { slug, imageTag })
    },

    async destroy(slug: string) {
      const tenant = await requireTenant(slug)
      requireTransition(tenant, 'destroying')

      await repo.updateTenantStatus(tenant.id, 'destroying')

      await execOrFail(
        `${composeCmd(slug, 'exec -T postgres pg_dump -U pagespace -d pagespace')} > ${basePath}/${slug}/backup.sql`,
        'backup',
        { cwd: basePath }
      )

      await execOrFail(
        composeCmd(slug, 'down --volumes'),
        'destroy',
        { cwd: basePath }
      )

      await repo.updateTenantStatus(tenant.id, 'destroyed')
      await repo.recordEvent(tenant.id, 'destroyed', { slug })
    },
  }
}
