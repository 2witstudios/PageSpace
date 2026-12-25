import type { ShellExecutor, ExecOptions, ExecResult } from './shell-executor'
import type { Tenant, TenantRepo } from './types'
import { hasExistingStack } from './existing-stack'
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

// Not left to `run`, which would replace a database container whose definition changed while the old
// version is still using it.
const START_DATABASES = 'up -d --no-recreate --wait postgres postgres-admin'
const RUN_MIGRATE = 'run --rm --no-deps -T migrate'

// Migration 0256 deletes the old session layout, which a script on an earlier release has to copy
// first (UPGRADE.md, "Minimum upgrade path"). True while 0256 is pending on a database with tables.
const BEFORE_0256_SQL =
  `SELECT to_regclass('public.users') IS NOT NULL AND (to_regclass('public.agent_workspace_nodes') IS NULL ` +
  `OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' ` +
  `AND table_name = 'conversations' AND column_name = 'workspaceId'))`
const CHECK_BEFORE_0256 =
  `exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"' sh "${BEFORE_0256_SQL}"`

// Migration 0411 stops, changing nothing, when an assistant session's owner has no Home drive.
// Matches the raised text, not the migration's own SQL, which a different failure can print.
// Keep these commands and checks in step with infrastructure/scripts/tenant-stack.sh.
const MISSING_HOME_DRIVES = /agent_workspaces drive backfill \(0411\): \d+ agent_workspaces row/

// The remedy from infrastructure/UPGRADE.md. Without the key, the script in an older image exits 0
// but writes activity-log entries that cannot be corrected, so it must not start.
const RUN_HOME_DRIVE_BACKFILL =
  `${RUN_MIGRATE} sh -c '[ -n "$ENCRYPTION_KEY" ] || ` +
  `{ echo "ENCRYPTION_KEY does not reach the migrate service: update docker-compose.tenant.yml and check .env" >&2; exit 1; }; ` +
  `exec bun scripts/backfill-imago-agents.ts'`

// Whether migrating moves chats (scripts/chats-to-move.ts). An older image, without that script, moves none.
const ASK_CHATS_TO_MOVE = `${RUN_MIGRATE} sh -c '[ ! -f scripts/chats-to-move.ts ] || exec bun scripts/chats-to-move.ts'`
// Nobody may write in a chat while it is moved, so the app is stopped first, and only for that.
const STOP_APP = 'stop cron web realtime processor'
// An older Compose file does not let migrate move them, so stopping the app would be for nothing.
// Its output holds the tenant's secrets: it is looked at here and never reported.
const SHOW_MIGRATE_CONFIG = 'config migrate'
const LIST_RUNNING = 'ps --services --status running --status restarting'

// The only parts of a migrate container's output that are kept. A Postgres error's detail can hold a
// row's values, such as an email address, and this is stored, logged and returned by the API.
const SAFE_OUTPUT = [
  /Gave up waiting for the migration lock [^\n]*/g,
  /Applying: [0-9a-f]+\.\.\. \(\d+\)/g,
  /\b(?:code|constraint|table|column): '[\w.$-]+'/g,
  /user \w+: FAILED — .*/g, // the backfill names users by id and errors by class only
  /Follow docs\/[\w-]+\.md and set BILLING_CUTOVER_OFFLINE=true/g,
  /ENCRYPTION_KEY does not reach the migrate service[^\n]*/g,
  /^Backfill failed: (?!ENCRYPTION_KEY).*$/gm, // the same script's own, by error class only
  /Moving chats stopped: [^\n]*/g, // scripts/move-chats-on-upgrade.ts: counts and error classes only
  /^did not complete: .*$/gm, // the shell executor's own, when the command could not start
]

/**
 * What the Imago backfill says when migrate succeeded but some accounts still have no agent
 * (`migrateOutcome` in scripts/backfill-imago-agents.ts): user ids and counts only.
 */
const BACKFILL_WARNING = /^Imago backfill warning: .*$/m

function describeMigrateOutput(output: string): string {
  const parts = SAFE_OUTPUT.flatMap((pattern) => (output.match(pattern) ?? []).slice(-5))
  if (MISSING_HOME_DRIVES.test(output)) parts.push('0411 found sessions whose owner has no Home drive')
  return [...new Set(parts), 'run the migrate service by hand for the full output'].join('; ')
}

/** An upgrade that stopped part-way. The message can hold Compose output; publicMessage is safe for API callers. */
export class UpgradeError extends Error {
  readonly publicMessage: string

  /** `down`: the app services that do not run now, or null when that could not be read. */
  constructor(readonly step: string, cause: Error, down: string[] | null) {
    super(cause.message)
    const recreating = step.startsWith('recreate-')
    this.publicMessage = `Upgrade stopped at ${step}. ` + (
      down === null
      ? 'Which services run could not be read: look on the host.'
      : recreating && down.length > 0
      ? `Not running now: ${down.join(', ')}. The databases are migrated: run the upgrade again.`
      : recreating
      ? 'The tenant may be running a mix of old and new services.'
      : down.length > 0
      ? `No service was recreated. Not running now: ${down.join(', ')}. Run the upgrade again. Or go back to the version from before (infrastructure/UPGRADE.md, "Chats move onto the Imago page"), but not if an earlier run already recreated a service: run the upgrade again. And once chats were moved, a version from before the release "Deleted chats stay out of lists" (25 December 2026) must not be started: that needs the backup.`
      : 'No service was recreated, so what was running still is.'
    )
  }
}

export function createTenantLifecycle(deps: LifecycleDeps) {
  const { repo, executor, pollHealth, composePath, basePath } = deps
  const busy = new Set<string>()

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

  /** The app services that do not run now, asked of Docker: an earlier upgrade may have stopped them. Null when it can't tell. */
  async function servicesDown(slug: string, options: ExecOptions): Promise<string[] | null> {
    try {
      const { exitCode, stdout } = await executor.exec(composeCmd(slug, LIST_RUNNING), options)
      if (exitCode !== 0) return null
      const running = new Set(stdout.split('\n').map((line) => line.trim()))
      return APP_SERVICES.filter((service) => !running.has(service))
    } catch {
      return null
    }
  }

  /** Resolves with the backfill's warning, or null when every account has its agent. */
  async function migrateDatabase(slug: string, options: ExecOptions): Promise<string | null> {
    let step = 'upgrade-migrate'
    let result = await runInMigrate(slug, RUN_MIGRATE, options)

    if (result.exitCode !== 0 && MISSING_HOME_DRIVES.test(result.output)) {
      step = 'upgrade-backfill-home-drives'
      result = await runInMigrate(slug, RUN_HOME_DRIVE_BACKFILL, options)
      if (result.exitCode === 0) {
        step = 'upgrade-migrate'
        result = await runInMigrate(slug, RUN_MIGRATE, options)
      }
    }

    if (result.exitCode !== 0) {
      throw new Error(`${step} failed (exit ${result.exitCode}): ${describeMigrateOutput(result.output)}`)
    }
    return result.output.match(BACKFILL_WARNING)?.[0].trim() ?? null
  }

  /** One operation at a time per tenant, so a retried request cannot run beside the one it repeats. */
  async function exclusively(slug: string, operation: () => Promise<void>): Promise<void> {
    if (busy.has(slug)) {
      throw new Error(`Tenant "${slug}" conflict: another operation on it is still running`)
    }
    busy.add(slug)
    try {
      await operation()
    } finally {
      busy.delete(slug)
    }
  }

  const operations = {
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
      // Upgrading starts databases and services, which would bring back a destroyed or suspended tenant
      if (tenant.status !== 'active') {
        throw new Error(`Upgrade conflict: tenant "${slug}" is ${tenant.status}, not active`)
      }
      const options = { cwd: basePath, env: { IMAGE_TAG: imageTag } }
      let step = 'pull'
      let warning: string | null = null

      try {
        // migrate too: `run` uses a cached image if the tag already exists on this host
        await execOrFail(composeCmd(slug, 'pull migrate web realtime processor cron'), 'upgrade-pull', options)

        step = 'start-databases'
        await execOrFail(composeCmd(slug, START_DATABASES), 'upgrade-start-databases', options)

        step = 'check-database'
        const before0256 = await execOrFail(composeCmd(slug, CHECK_BEFORE_0256), 'upgrade-check-database', options)
        if (before0256.stdout.trim() !== 'f') {
          throw new Error('Migration 0256 is pending and would delete the session layout. See "Minimum upgrade path" in infrastructure/UPGRADE.md')
        }

        step = 'check-chats'
        const chats = await runInMigrate(slug, ASK_CHATS_TO_MOVE, options)
        if (chats.exitCode !== 0) throw new Error(`upgrade-check-chats failed (exit ${chats.exitCode}): ${describeMigrateOutput(chats.output)}`)
        if (/^CHATS_TO_MOVE=yes/m.test(chats.output)) {
          step = 'check-compose-file'
          const file = await executor.exec(composeCmd(slug, SHOW_MIGRATE_CONFIG), options)
          if (file.exitCode !== 0) throw new Error(`docker compose config failed (exit ${file.exitCode}): run it by hand to see why`)
          if (!file.stdout.includes('MOVE_CHATS_DURING_MIGRATE')) throw new Error(`This release moves chats, and ${composePath} is from before it. Update that file first`)
          step = 'stop-app'
          await execOrFail(composeCmd(slug, STOP_APP), 'upgrade-stop-app', options)
        }

        step = 'migrate'
        warning = await migrateDatabase(slug, options)
        if (warning) console.warn(`Upgrade of tenant "${slug}": ${warning}`)

        for (const service of ['processor', 'web', 'realtime', 'cron']) {
          step = `recreate-${service}`
          await execOrFail(composeCmd(slug, `up -d --no-deps ${service}`), `upgrade-recreate-${service}`, options)
        }
      } catch (error) {
        const down = await servicesDown(slug, options)
        const failure = new UpgradeError(step, error as Error, down)
        try {
          await repo.recordEvent(tenant.id, 'upgrade_failed', {
            slug, imageTag, step, error: failure.message, ...(down?.length && { down }), ...(warning && { warning }),
          })
        } catch (recordError) {
          console.error(`Could not record the failed upgrade of tenant "${slug}":`, recordError)
        }
        throw failure
      }

      await repo.recordEvent(tenant.id, 'upgraded', { slug, imageTag, ...(warning && { warning }) })
    },

    async destroy(slug: string) {
      const tenant = await requireTenant(slug)
      requireTransition(tenant, 'destroying')

      // A failed provision normally cleaned up after itself, so there is no database to back up
      const alreadyGone = tenant.status === 'failed' && !(await hasExistingStack(executor, slug))

      // What a failed cleanup left may not include a running database, and then there is nothing to back up
      const noDatabase = tenant.status === 'failed' && !alreadyGone &&
        (await execOrFail(composeCmd(slug, 'ps -q --status running postgres'), 'find-database', { cwd: basePath })).stdout.trim() === ''

      await repo.updateTenantStatus(tenant.id, 'destroying')

      if (alreadyGone) {
        await repo.updateTenantStatus(tenant.id, 'destroyed')
        await repo.recordEvent(tenant.id, 'destroyed', { slug })
        return
      }

      if (!noDatabase) {
        await execOrFail(
          `${composeCmd(slug, 'exec -T postgres pg_dump -U pagespace -d pagespace')} > ${basePath}/${slug}/backup.sql`,
          'backup',
          { cwd: basePath }
        )
      }

      await execOrFail(
        composeCmd(slug, 'down --volumes'),
        'destroy',
        { cwd: basePath }
      )

      await repo.updateTenantStatus(tenant.id, 'destroyed')
      await repo.recordEvent(tenant.id, 'destroyed', { slug })
    },
  }

  return {
    /** For callers that do not wait for an operation and have to answer now. */
    isBusy: (slug: string) => busy.has(slug),
    suspend: (slug: string) => exclusively(slug, () => operations.suspend(slug)),
    resume: (slug: string) => exclusively(slug, () => operations.resume(slug)),
    upgrade: (slug: string, imageTag: string) => exclusively(slug, () => operations.upgrade(slug, imageTag)),
    destroy: (slug: string) => exclusively(slug, () => operations.destroy(slug)),
  }
}
