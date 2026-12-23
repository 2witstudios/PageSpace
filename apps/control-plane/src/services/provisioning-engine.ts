import type { ShellExecutor } from './shell-executor'
import type { TenantRepo } from './types'
import { hasExistingStack } from './existing-stack'
import { validateSlug } from '../validation/tenant-validation'

type FsLike = {
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>
  writeFile(path: string, data: string): Promise<void>
}

type AdminSeeder = {
  seed(input: { slug: string; ownerEmail: string }): Promise<{
    email: string
    alreadyExisted: boolean
  }>
}

type ProvisioningEmailData = {
  loginUrl: string
  adminEmail: string
}

export type ProvisioningDeps = {
  repo: TenantRepo
  executor: ShellExecutor
  fs: FsLike
  seeder: AdminSeeder
  pollHealth: (slug: string) => Promise<{ healthy: boolean; reason?: string }>
  sendProvisioningEmail?: (data: ProvisioningEmailData) => Promise<void>
  tenantBaseDomain?: string
  /** How long Docker gets to finish what a failed `up` had started before the cleanup is checked. */
  cleanupSettleMs?: number
  basePath: string
  scriptsPath: string
  composePath: string
}

type ProvisionRequest = {
  slug: string
  name?: string
  ownerEmail: string
  tier: string
  /** Saved with the tenant record, so that a paid tenant can be traced to its payment from the start. */
  stripeCustomerId?: string
  stripeSubscriptionId?: string
}

type ProvisionResult = { tenantId: string; email: string }

// The tenant cannot be deleted until its cleanup ends, so a Docker that stops answering must not hold it
const CLEANUP_TIMEOUT_MS = 5 * 60_000

export function createProvisioningEngine(deps: ProvisioningDeps) {
  const {
    repo, executor, fs, seeder, pollHealth,
    sendProvisioningEmail = async () => { console.warn('sendProvisioningEmail not configured — skipping provisioning email') },
    tenantBaseDomain = 'pagespace.ai',
    cleanupSettleMs = 3000,
    basePath, scriptsPath, composePath,
  } = deps

  const stackExists = (slug: string) => hasExistingStack(executor, slug)

  /**
   * Resolves once the tenant is recorded, which is when a caller may promise that it will be
   * provisioned. `finished` settles when the provision has succeeded, or failed and been cleaned up.
   */
  async function start(request: ProvisionRequest): Promise<{ tenantId: string; finished: Promise<ProvisionResult> }> {
    // Step 1: Validate slug (defense-in-depth)
    const slugResult = validateSlug(request.slug)
    if (!slugResult.valid) {
      throw new Error(`Invalid slug: ${slugResult.error}`)
    }

    // Step 2: Check for duplicate slug
    const existing = await repo.getTenantBySlug(request.slug)
    if (existing) {
      throw new Error(`Tenant slug "${request.slug}" conflict: already exists`)
    }

    // A stack started by hand has no tenant record. Provisioning over it would replace its .env, and
    // the cleanup below would delete its data. Refused before a record exists, because deleting that
    // record would delete the stack too. Logged because nobody may be waiting for this call.
    if (await stackExists(request.slug)) {
      const conflict = new Error(
        `Tenant slug "${request.slug}" conflict: Docker already has containers or volumes for ps-${request.slug}`
      )
      console.error('Provisioning refused:', conflict)
      throw conflict
    }

    // Step 3: Create tenant record with provisioning status
    const tenant = await repo.createTenant({
      slug: request.slug,
      name: request.name ?? request.slug,
      ownerEmail: request.ownerEmail,
      tier: request.tier,
      stripeCustomerId: request.stripeCustomerId,
      stripeSubscriptionId: request.stripeSubscriptionId,
    })

    return { tenantId: tenant.id, finished: finish(tenant, request) }
  }

  async function finish(tenant: { id: string }, request: ProvisionRequest): Promise<ProvisionResult> {
    const tenantDir = `${basePath}/${request.slug}`
    const composeCmd = `docker compose -p ps-${request.slug} -f ${composePath} --env-file ${tenantDir}/.env`
    let needsCleanup = false

    try {
      // Step 4: Generate env file via shell script
      const envResult = await executor.exec(
        `${scriptsPath}/generate-tenant-env.sh ${request.slug}`,
        { cwd: scriptsPath }
      )
      if (envResult.exitCode !== 0) {
        throw Object.assign(new Error(`Env generation failed: ${envResult.stderr}`), { step: 'generate-env' })
      }

      // Step 5: Write env to tenants/{slug}/.env
      await fs.mkdir(tenantDir, { recursive: true })
      await fs.writeFile(`${tenantDir}/.env`, envResult.stdout)

      // Step 6: Docker compose up
      needsCleanup = true
      const composeResult = await executor.exec(`${composeCmd} up -d`, { cwd: basePath })
      if (composeResult.exitCode !== 0) {
        throw Object.assign(new Error(`Docker compose up failed: ${composeResult.stderr}`), { step: 'compose-up' })
      }

      // Step 7: Poll health
      const healthResult = await pollHealth(request.slug)
      if (!healthResult.healthy) {
        throw Object.assign(new Error(`Health check failed: ${healthResult.reason ?? 'services not healthy'}`), { step: 'poll-health' })
      }

      // Step 8: Seed admin user
      const seedResult = await seeder.seed({
        slug: request.slug,
        ownerEmail: request.ownerEmail,
      })

      // The tenant works from here on: a record that cannot be written must not delete it
      needsCleanup = false

      // Step 9: Send provisioning email (fire-and-forget — must not fail provisioning)
      try {
        await sendProvisioningEmail({
          loginUrl: `https://${request.slug}.${tenantBaseDomain}`,
          adminEmail: request.ownerEmail,
        })
      } catch {
        // Email failure must NOT fail provisioning
      }

      // Step 10: Update status to active
      await repo.updateTenantStatus(tenant.id, 'active')

      // Step 11: Record provisioned event
      await repo.recordEvent(tenant.id, 'provisioned', {
        ownerEmail: request.ownerEmail,
        tier: request.tier,
      })

      return {
        tenantId: tenant.id,
        email: seedResult.email,
      }
    } catch (error) {
      const step = (error as { step?: string }).step ?? 'unknown'
      const message = (error as Error).message

      try {
        await repo.recordEvent(tenant.id, 'provisioning_failed', { step, error: message })
      } catch (recordError) {
        console.error(`Could not record the failed provision of tenant "${request.slug}":`, recordError)
      }

      if (needsCleanup) {
        try {
          // `down` can succeed while Docker is still creating a container that the failed `up` asked
          // for, which then stays behind. So look again, and take down what appeared since.
          for (let attempt = 1; ; attempt++) {
            const cleanup = await executor.exec(`${composeCmd} down --volumes`, {
              cwd: basePath,
              timeout: CLEANUP_TIMEOUT_MS,
            })
            if (cleanup.exitCode !== 0) {
              throw new Error(`exit ${cleanup.exitCode}: ${cleanup.stderr}`)
            }
            await new Promise((resolve) => setTimeout(resolve, cleanupSettleMs))
            if (!(await stackExists(request.slug))) break
            if (attempt === 2) throw new Error('containers or volumes are still there after two attempts')
          }
        } catch (cleanupError) {
          // Never replaces the provisioning error, which is what the caller needs
          console.error(
            `Cleanup of failed tenant "${request.slug}" failed; its containers and volumes may remain:`,
            cleanupError
          )
          try {
            await repo.recordEvent(tenant.id, 'provisioning_cleanup_failed', {
              error: (cleanupError as Error).message,
            })
          } catch (recordError) {
            console.error(`Could not record the failed cleanup of tenant "${request.slug}":`, recordError)
          }
        }
      }

      // Last, because a failed tenant can be deleted, and that must not run beside the cleanup
      try {
        await repo.updateTenantStatus(tenant.id, 'failed')
      } catch (statusError) {
        console.error(`Could not mark tenant "${request.slug}" as failed:`, statusError)
      }

      throw error
    }
  }

  return {
    /** For callers that do not wait for provision() and have to answer now. */
    stackExists,
    start,

    async provision(request: ProvisionRequest): Promise<ProvisionResult> {
      return (await start(request)).finished
    },
  }
}
