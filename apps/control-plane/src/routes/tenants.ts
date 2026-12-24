import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import type { AlertOperators } from '../services/operator-alert'
import { provisionPaidTenant, type PaidProvisioningDeps } from '../services/paid-provisioning'
import { validateSlug, validateEmail, validateTier } from '../validation/tenant-validation'
import { UpgradeError } from '../services/tenant-lifecycle'
import { canTransition, type TenantStatus } from '../validation/status-transitions'

const VALID_STATUSES: ReadonlySet<string> = new Set<string>([
  'provisioning', 'active', 'suspended', 'destroying', 'destroyed', 'failed',
])

type ProvisioningEngine = {
  stackExists(slug: string): Promise<boolean>
  provision(request: { slug: string; name?: string; ownerEmail: string; tier: string }): Promise<unknown>
} & PaidProvisioningDeps['provisioningEngine']

type Lifecycle = {
  isBusy(slug: string): boolean
  suspend(slug: string): Promise<void>
  resume(slug: string): Promise<void>
  upgrade(slug: string, imageTag: string): Promise<void>
  destroy(slug: string): Promise<void>
}

type TenantRouteRepo = {
  getTenantBySlug(slug: string): Promise<Record<string, unknown> | null>
  listTenants(options: { status?: TenantStatus }): Promise<unknown[]>
  getRecentEvents(tenantId: string, limit: number): Promise<unknown[]>
} & PaidProvisioningDeps['repo']

export type TenantRouteDeps = {
  repo: TenantRouteRepo
  provisioningEngine: ProvisioningEngine
  lifecycle: Lifecycle
  alertOperators: AlertOperators
}

function classifyError(error: Error): { status: number; error: string } {
  // First: its message holds command output, which can contain any of the phrases below
  if (error instanceof UpgradeError) return { status: 500, error: error.publicMessage }
  const msg = error.message
  if (msg.includes('Invalid slug')) return { status: 400, error: msg }
  if (msg.includes('not found')) return { status: 404, error: msg }
  if (msg.includes('Cannot transition') || msg.includes('conflict') || msg.includes('already exists')) {
    return { status: 409, error: msg }
  }
  return { status: 500, error: 'Internal server error' }
}

function handleRouteError(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  const classified = classifyError(error as Error)
  if (classified.status === 500) {
    request.log.error({ err: error }, 'unhandled route error')
  }
  return reply.status(classified.status).send({ error: classified.error })
}

export async function tenantRoutes(app: FastifyInstance, deps: TenantRouteDeps) {
  const { repo, provisioningEngine, lifecycle, alertOperators } = deps

  // POST /api/tenants — validate input + fire-and-forget provisioning
  app.post('/api/tenants', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body as Record<string, string> | undefined
    if (!body) return reply.status(400).send({ error: 'Request body is required' })

    const { slug, name, ownerEmail, tier, stripeCustomerId, stripeSubscriptionId } = body

    const errors: string[] = []
    if (typeof slug !== 'string' || slug.length === 0) errors.push('slug is required')
    if (typeof name !== 'string' || name.length === 0) errors.push('name is required')
    if (typeof ownerEmail !== 'string' || ownerEmail.length === 0) errors.push('ownerEmail is required')
    if (typeof tier !== 'string' || tier.length === 0) errors.push('tier is required')

    const paid = stripeCustomerId !== undefined || stripeSubscriptionId !== undefined
    if (paid && !(typeof stripeCustomerId === 'string' && stripeCustomerId && typeof stripeSubscriptionId === 'string' && stripeSubscriptionId)) {
      errors.push('stripeCustomerId and stripeSubscriptionId go together')
    }

    if (errors.length > 0) {
      return reply.status(400).send({ error: errors.join(', ') })
    }

    const slugResult = validateSlug(slug)
    if (!slugResult.valid) return reply.status(400).send({ error: slugResult.error })

    const emailResult = validateEmail(ownerEmail)
    if (!emailResult.valid) return reply.status(400).send({ error: emailResult.error })

    const tierResult = validateTier(tier)
    if (!tierResult.valid) return reply.status(400).send({ error: tierResult.error })

    // Before the checks below: they would refuse a payment that is already being provisioned
    if (paid) {
      try {
        const started = await provisionPaidTenant(
          { repo, provisioningEngine, alertOperators },
          { slug, name, ownerEmail, tier, stripeCustomerId, stripeSubscriptionId },
          request.log
        )
        return reply.status(started ? 202 : 200).send({ slug, name, ownerEmail, tier, status: started ? 'provisioning' : 'exists' })
      } catch (error) {
        const { status, error: message } = classifyError(error as Error)
        return reply.status(status).send({ error: message })
      }
    }

    // Fast-path duplicate check
    const existing = await repo.getTenantBySlug(slug)
    if (existing) {
      return reply.status(409).send({ error: `Tenant slug "${slug}" already exists` })
    }

    // provision() refuses this too, but it is not awaited, so the caller has to be told here
    try {
      if (await provisioningEngine.stackExists(slug)) {
        return reply.status(409).send({
          error: `Tenant slug "${slug}" conflict: Docker already has containers or volumes for ps-${slug}`,
        })
      }
    } catch (error) {
      // Not classified by its text: Docker's own message can contain "not found"
      request.log.error({ err: error, slug }, 'could not check Docker for an existing stack')
      return reply.status(500).send({ error: 'Internal server error' })
    }

    // Fire-and-forget: engine owns tenant creation + provisioning
    provisioningEngine.provision({ slug, name, ownerEmail, tier }).catch(() => {
      // Provisioning errors are recorded by the engine itself
    })

    return reply.status(202).send({ slug, name, ownerEmail, tier, status: 'provisioning' })
  })

  // GET /api/tenants — list
  app.get('/api/tenants', async (request: FastifyRequest, reply: FastifyReply) => {
    const query = request.query as Record<string, string>
    const status = query.status

    if (status && !VALID_STATUSES.has(status)) {
      return reply.status(400).send({ error: `Invalid status "${status}". Must be one of: ${[...VALID_STATUSES].join(', ')}` })
    }

    const tenantList = await repo.listTenants({ status: status as TenantStatus | undefined })
    return reply.send({ tenants: tenantList })
  })

  // GET /api/tenants/:slug — detail with recent events
  app.get('/api/tenants/:slug', async (request: FastifyRequest, reply: FastifyReply) => {
    const { slug } = request.params as { slug: string }

    const tenant = await repo.getTenantBySlug(slug)
    if (!tenant) return reply.status(404).send({ error: `Tenant "${slug}" not found` })

    const recentEvents = await repo.getRecentEvents(tenant.id as string, 20)
    return reply.send({ ...tenant, recentEvents })
  })

  // POST /api/tenants/:slug/suspend
  app.post('/api/tenants/:slug/suspend', async (request: FastifyRequest, reply: FastifyReply) => {
    const { slug } = request.params as { slug: string }

    try {
      await lifecycle.suspend(slug)
      const tenant = await repo.getTenantBySlug(slug)
      return reply.send(tenant)
    } catch (error) {
      return handleRouteError(error, request, reply)
    }
  })

  // POST /api/tenants/:slug/resume
  app.post('/api/tenants/:slug/resume', async (request: FastifyRequest, reply: FastifyReply) => {
    const { slug } = request.params as { slug: string }

    try {
      await lifecycle.resume(slug)
      const tenant = await repo.getTenantBySlug(slug)
      return reply.send(tenant)
    } catch (error) {
      return handleRouteError(error, request, reply)
    }
  })

  // POST /api/tenants/:slug/upgrade
  app.post('/api/tenants/:slug/upgrade', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body as Record<string, string> | undefined
    const imageTag = body?.imageTag

    if (!imageTag) {
      return reply.status(400).send({ error: 'imageTag is required' })
    }

    const { slug } = request.params as { slug: string }

    try {
      await lifecycle.upgrade(slug, imageTag)
      const tenant = await repo.getTenantBySlug(slug)
      return reply.send(tenant)
    } catch (error) {
      return handleRouteError(error, request, reply)
    }
  })

  // DELETE /api/tenants/:slug — validate then fire-and-forget destroy
  app.delete('/api/tenants/:slug', async (request: FastifyRequest, reply: FastifyReply) => {
    const { slug } = request.params as { slug: string }

    // Validate existence and transition before firing async destroy
    const tenant = await repo.getTenantBySlug(slug)
    if (!tenant) {
      return reply.status(404).send({ error: `Tenant "${slug}" not found` })
    }

    if (!canTransition(tenant.status as TenantStatus, 'destroying')) {
      return reply.status(409).send({
        error: `Cannot transition from ${tenant.status} to destroying`,
      })
    }

    // destroy() refuses this too, but it is not awaited, so the caller has to be told here
    if (lifecycle.isBusy(slug)) {
      return reply.status(409).send({ error: `Tenant "${slug}" conflict: another operation on it is still running` })
    }

    // Fire-and-forget: destroy runs backup + teardown in background
    lifecycle.destroy(slug).catch((error) => {
      app.log.error({ err: error, slug }, 'tenant destruction failed')
    })

    return reply.status(202).send({ message: `Destruction of "${slug}" initiated` })
  })
}
