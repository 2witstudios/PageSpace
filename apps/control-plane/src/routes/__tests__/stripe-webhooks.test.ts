import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createApp } from '../../app'

const API_KEY = 'test-api-key-secret'
const WEBHOOK_SECRET = 'whsec_test_secret'

function makeMocks() {
  return {
    repo: {
      createTenant: vi.fn(),
      getTenantBySlug: vi.fn(),
      getTenantById: vi.fn(),
      getTenantByStripeSubscription: vi.fn(),
      listTenants: vi.fn().mockResolvedValue([]),
      updateTenantStatus: vi.fn(),
      updateHealthStatus: vi.fn(),
      deleteTenant: vi.fn(),
      recordEvent: vi.fn(),
      getRecentEvents: vi.fn().mockResolvedValue([]),
    },
    provisioningEngine: {
      stackExists: vi.fn().mockResolvedValue(false),
      isProvisioning: vi.fn().mockReturnValue(false),
      provision: vi.fn().mockResolvedValue({ tenantId: 'new-id' }),
      start: vi.fn().mockResolvedValue({ tenantId: 'new-id', finished: Promise.resolve() }),
    },
    lifecycle: {
      isBusy: vi.fn().mockReturnValue(false),
      suspend: vi.fn(),
      resume: vi.fn(),
      upgrade: vi.fn(),
      destroy: vi.fn(),
    },
    stripe: {
      webhooks: {
        constructEvent: vi.fn(),
      },
    },
    alertOperators: vi.fn(),
  }
}

function buildApp(mocks = makeMocks()) {
  process.env.CONTROL_PLANE_API_KEY = API_KEY
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET
  return {
    app: createApp({ logger: false, ...mocks }),
    ...mocks,
  }
}

function makeCheckoutEvent(metadata: Record<string, string> = {}) {
  return {
    type: 'checkout.session.completed',
    data: {
      object: {
        mode: 'subscription',
        customer: 'cus_abc123',
        subscription: 'sub_abc123',
        customer_email: 'owner@acme.com' as string | null,
        metadata: {
          slug: 'acme-corp',
          tier: 'pro',
          ...metadata,
        },
      },
    },
  }
}

function makeSubscriptionDeletedEvent(subscriptionId = 'sub_abc123') {
  return {
    type: 'customer.subscription.deleted',
    data: {
      object: {
        id: subscriptionId,
        customer: 'cus_abc123',
      },
    },
  }
}

function makePaymentFailedEvent(attemptCount: number, subscriptionId = 'sub_abc123') {
  return {
    type: 'invoice.payment_failed',
    data: {
      object: {
        subscription: subscriptionId,
        attempt_count: attemptCount,
      },
    },
  }
}

function makeSubscriptionUpdatedEvent(status: string, subscriptionId = 'sub_abc123') {
  return {
    type: 'customer.subscription.updated',
    data: {
      object: {
        id: subscriptionId,
        status,
        customer: 'cus_abc123',
      },
    },
  }
}

function makeTenant(overrides: Record<string, unknown> = {}) {
  return {
    id: 'tenant-1',
    slug: 'acme-corp',
    name: 'Acme Corp',
    status: 'active',
    tier: 'pro',
    ownerEmail: 'admin@acme.com',
    stripeCustomerId: 'cus_abc123',
    stripeSubscriptionId: 'sub_abc123',
    ...overrides,
  }
}

describe('stripe webhook route', () => {
  beforeEach(() => {
    process.env.CONTROL_PLANE_API_KEY = API_KEY
    process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET
  })

  // ──────────────────────────────────────────────
  // Signature verification
  // ──────────────────────────────────────────────
  describe('signature verification', () => {
    it('given invalid signature, should return 400 and not process', async () => {
      const mocks = makeMocks()
      mocks.stripe.webhooks.constructEvent.mockImplementation(() => {
        throw new Error('Invalid signature')
      })
      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'bad_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(400)
      expect(response.json().error).toMatch(/signature/i)
      expect(mocks.provisioningEngine.provision).not.toHaveBeenCalled()
      expect(mocks.lifecycle.suspend).not.toHaveBeenCalled()
    })

    it('given no stripe-signature header, should return 400', async () => {
      const mocks = makeMocks()
      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(400)
    })
  })

  // ──────────────────────────────────────────────
  // Auth bypass — webhooks must NOT require API key
  // ──────────────────────────────────────────────
  describe('auth bypass', () => {
    it('given valid webhook signature but no API key, should process normally', async () => {
      const mocks = makeMocks()
      const event = { type: 'unknown.event', data: { object: {} } }
      mocks.stripe.webhooks.constructEvent.mockReturnValue(event)
      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      // Should NOT return 401 — webhook bypasses API key auth
      expect(response.statusCode).toBe(200)
    })
  })

  // ──────────────────────────────────────────────
  // checkout.session.completed
  // ──────────────────────────────────────────────
  describe('checkout.session.completed', () => {
    const payment = {
      slug: 'acme-corp',
      stripeCustomerId: 'cus_abc123',
      stripeSubscriptionId: 'sub_abc123',
    }

    function deliver(mocks: ReturnType<typeof makeMocks>, event = makeCheckoutEvent()) {
      mocks.stripe.webhooks.constructEvent.mockReturnValue(event)
      return buildApp(mocks).app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })
    }

    it('given a paid checkout, should record the payment with the tenant and answer before the provision ends', async () => {
      const mocks = makeMocks()
      mocks.provisioningEngine.start.mockResolvedValue({ tenantId: 'new-id', finished: new Promise(() => {}) })

      const response = await deliver(mocks)

      expect(response.statusCode).toBe(200)
      expect(mocks.provisioningEngine.start).toHaveBeenCalledWith({
        ...payment,
        name: 'acme-corp',
        ownerEmail: 'owner@acme.com',
        tier: 'pro',
      })
      expect(mocks.alertOperators).not.toHaveBeenCalled()
    })

    it('given the provision fails after the answer, should alert the operators without personal data', async () => {
      const mocks = makeMocks()
      let fail: (error: Error) => void = () => {}
      mocks.provisioningEngine.start.mockResolvedValue({
        tenantId: 'new-id',
        finished: new Promise((_, reject) => { fail = reject }),
      })

      const response = await deliver(mocks)
      expect(response.statusCode).toBe(200)
      expect(mocks.alertOperators).not.toHaveBeenCalled()

      fail(new Error('compose failed for owner@acme.com'))
      await vi.waitFor(() => expect(mocks.alertOperators).toHaveBeenCalledTimes(1))
      expect(mocks.alertOperators).toHaveBeenCalledWith(expect.stringContaining('provisioning their tenant failed'), {
        ...payment,
        tenantId: 'new-id',
      })
      expect(JSON.stringify(mocks.alertOperators.mock.calls)).not.toContain('owner@acme.com')
    })

    it('given the database is down, should still alert and return 500 so Stripe sends it again', async () => {
      const mocks = makeMocks()
      mocks.repo.getTenantByStripeSubscription.mockRejectedValue(new Error('db down'))

      const response = await deliver(mocks)

      expect(response.statusCode).toBe(500)
      expect(mocks.alertOperators).toHaveBeenCalledWith(expect.stringContaining('could not be created'), payment)
    })

    it('given the tenant cannot be recorded, should alert and return 500 so Stripe sends it again', async () => {
      const mocks = makeMocks()
      mocks.provisioningEngine.start.mockRejectedValue(new Error('db down'))

      const response = await deliver(mocks)

      expect(response.statusCode).toBe(500)
      expect(mocks.alertOperators).toHaveBeenCalledWith(expect.stringContaining('could not be created'), payment)
    })

    it.each(['provisioning', 'active', 'failed'])(
      'given the event again while its tenant is %s, should return 200 and not provision or alert',
      async (status) => {
        const mocks = makeMocks()
        mocks.repo.getTenantByStripeSubscription.mockResolvedValue(makeTenant({ status }))
        mocks.provisioningEngine.isProvisioning.mockReturnValue(status === 'provisioning')

        const response = await deliver(mocks)

        expect(response.statusCode).toBe(200)
        expect(mocks.provisioningEngine.start).not.toHaveBeenCalled()
        expect(mocks.alertOperators).not.toHaveBeenCalled()
      }
    )

    it('given a tenant that was recorded but that nothing is provisioning, should alert and return 500', async () => {
      const mocks = makeMocks()
      // The record was saved, but the reply that said so was lost
      mocks.repo.getTenantByStripeSubscription
        .mockResolvedValueOnce(null)
        .mockResolvedValue(makeTenant({ status: 'provisioning' }))
      mocks.provisioningEngine.start.mockRejectedValue(new Error('connection reset'))

      const response = await deliver(mocks)

      expect(response.statusCode).toBe(500)
      expect(mocks.alertOperators).toHaveBeenCalledWith(expect.stringContaining('could not be created'), payment)
    })

    it('given the event twice at once, should return 200 for the one that lost, without an alert', async () => {
      const mocks = makeMocks()
      mocks.repo.getTenantByStripeSubscription.mockResolvedValueOnce(null).mockResolvedValueOnce(makeTenant())
      mocks.provisioningEngine.start.mockRejectedValue(new Error('duplicate key'))

      const response = await deliver(mocks)

      expect(response.statusCode).toBe(200)
      expect(mocks.alertOperators).not.toHaveBeenCalled()
    })

    it.each([
      ['a credit pack', { mode: 'payment' }],
      ['a subscription without a slug', { metadata: {} }],
      ['a checkout without metadata', { metadata: null }],
    ])('given %s sold through the same Stripe account, should return 200 without provisioning or an alert', async (_, session) => {
      const mocks = makeMocks()
      const event = makeCheckoutEvent()
      Object.assign(event.data.object, session)

      const response = await deliver(mocks, event)

      expect(response.statusCode).toBe(200)
      expect(mocks.provisioningEngine.start).not.toHaveBeenCalled()
      expect(mocks.alertOperators).not.toHaveBeenCalled()
    })

    it('given a paid checkout without an email, should alert and return 200', async () => {
      const mocks = makeMocks()
      const event = makeCheckoutEvent()
      event.data.object.customer_email = null

      const response = await deliver(mocks, event)

      expect(response.statusCode).toBe(200)
      expect(mocks.alertOperators).toHaveBeenCalledWith(expect.stringContaining('no email'), payment)
    })
  })

  // ──────────────────────────────────────────────
  // customer.subscription.deleted
  // ──────────────────────────────────────────────
  describe('customer.subscription.deleted', () => {
    it('given tenant found by subscription, should call suspend', async () => {
      const mocks = makeMocks()
      const event = makeSubscriptionDeletedEvent()
      mocks.stripe.webhooks.constructEvent.mockReturnValue(event)
      mocks.repo.getTenantByStripeSubscription.mockResolvedValue(makeTenant())

      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.repo.getTenantByStripeSubscription).toHaveBeenCalledWith('sub_abc123')
      expect(mocks.lifecycle.suspend).toHaveBeenCalledWith('acme-corp')
    })

    it('given the paid tenant failed to provision, should return 200 without calling suspend', async () => {
      const mocks = makeMocks()
      mocks.stripe.webhooks.constructEvent.mockReturnValue(makeSubscriptionDeletedEvent())
      mocks.repo.getTenantByStripeSubscription.mockResolvedValue(makeTenant({ status: 'failed' }))

      const response = await buildApp(mocks).app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.lifecycle.suspend).not.toHaveBeenCalled()
    })

    it('given no tenant found, should return 200 without suspending', async () => {
      const mocks = makeMocks()
      const event = makeSubscriptionDeletedEvent('sub_unknown')
      mocks.stripe.webhooks.constructEvent.mockReturnValue(event)
      mocks.repo.getTenantByStripeSubscription.mockResolvedValue(null)

      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.lifecycle.suspend).not.toHaveBeenCalled()
    })

    it('given tenant already suspended (idempotent replay), should return 200 without calling suspend', async () => {
      const mocks = makeMocks()
      const event = makeSubscriptionDeletedEvent()
      mocks.stripe.webhooks.constructEvent.mockReturnValue(event)
      mocks.repo.getTenantByStripeSubscription.mockResolvedValue(makeTenant({ status: 'suspended' }))

      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.lifecycle.suspend).not.toHaveBeenCalled()
    })

    it('given tenant already destroyed, should return 200 without calling suspend', async () => {
      const mocks = makeMocks()
      const event = makeSubscriptionDeletedEvent()
      mocks.stripe.webhooks.constructEvent.mockReturnValue(event)
      mocks.repo.getTenantByStripeSubscription.mockResolvedValue(makeTenant({ status: 'destroyed' }))

      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.lifecycle.suspend).not.toHaveBeenCalled()
    })
  })

  // ──────────────────────────────────────────────
  // invoice.payment_failed
  // ──────────────────────────────────────────────
  describe('invoice.payment_failed', () => {
    it('given attempt_count >= 3, should suspend tenant', async () => {
      const mocks = makeMocks()
      const event = makePaymentFailedEvent(3)
      mocks.stripe.webhooks.constructEvent.mockReturnValue(event)
      mocks.repo.getTenantByStripeSubscription.mockResolvedValue(makeTenant())

      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.lifecycle.suspend).toHaveBeenCalledWith('acme-corp')
    })

    it('given attempt_count < 3, should record event but not suspend', async () => {
      const mocks = makeMocks()
      const event = makePaymentFailedEvent(1)
      mocks.stripe.webhooks.constructEvent.mockReturnValue(event)
      const tenant = makeTenant()
      mocks.repo.getTenantByStripeSubscription.mockResolvedValue(tenant)

      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.lifecycle.suspend).not.toHaveBeenCalled()
      expect(mocks.repo.recordEvent).toHaveBeenCalledWith(
        tenant.id,
        'payment_failed',
        expect.objectContaining({ attemptCount: 1 })
      )
    })

    it('given attempt_count = 2, should record event but not suspend', async () => {
      const mocks = makeMocks()
      const event = makePaymentFailedEvent(2)
      mocks.stripe.webhooks.constructEvent.mockReturnValue(event)
      const tenant = makeTenant()
      mocks.repo.getTenantByStripeSubscription.mockResolvedValue(tenant)

      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.lifecycle.suspend).not.toHaveBeenCalled()
      expect(mocks.repo.recordEvent).toHaveBeenCalled()
    })

    it('given attempt_count >= 3 but tenant already suspended (idempotent), should return 200 without calling suspend', async () => {
      const mocks = makeMocks()
      const event = makePaymentFailedEvent(3)
      mocks.stripe.webhooks.constructEvent.mockReturnValue(event)
      mocks.repo.getTenantByStripeSubscription.mockResolvedValue(makeTenant({ status: 'suspended' }))

      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.lifecycle.suspend).not.toHaveBeenCalled()
    })
  })

  // ──────────────────────────────────────────────
  // customer.subscription.updated — recovery
  // ──────────────────────────────────────────────
  describe('customer.subscription.updated', () => {
    it('given status=active and tenant is suspended, should resume', async () => {
      const mocks = makeMocks()
      const event = makeSubscriptionUpdatedEvent('active')
      mocks.stripe.webhooks.constructEvent.mockReturnValue(event)
      mocks.repo.getTenantByStripeSubscription.mockResolvedValue(
        makeTenant({ status: 'suspended' })
      )

      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.lifecycle.resume).toHaveBeenCalledWith('acme-corp')
    })

    it('given status=active but tenant is already active, should not resume', async () => {
      const mocks = makeMocks()
      const event = makeSubscriptionUpdatedEvent('active')
      mocks.stripe.webhooks.constructEvent.mockReturnValue(event)
      mocks.repo.getTenantByStripeSubscription.mockResolvedValue(
        makeTenant({ status: 'active' })
      )

      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.lifecycle.resume).not.toHaveBeenCalled()
    })

    it('given status=canceled, should not resume', async () => {
      const mocks = makeMocks()
      const event = makeSubscriptionUpdatedEvent('canceled')
      mocks.stripe.webhooks.constructEvent.mockReturnValue(event)

      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.lifecycle.resume).not.toHaveBeenCalled()
    })
  })

  // ──────────────────────────────────────────────
  // Unknown event type
  // ──────────────────────────────────────────────
  describe('unknown event', () => {
    it('given unknown event type, should return 200 and ignore', async () => {
      const mocks = makeMocks()
      const event = { type: 'some.unknown.event', data: { object: {} } }
      mocks.stripe.webhooks.constructEvent.mockReturnValue(event)

      const { app } = buildApp(mocks)

      const response = await app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'stripe-signature': 'valid_sig', 'content-type': 'application/json' },
        payload: '{}',
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.provisioningEngine.provision).not.toHaveBeenCalled()
      expect(mocks.lifecycle.suspend).not.toHaveBeenCalled()
      expect(mocks.lifecycle.resume).not.toHaveBeenCalled()
    })
  })
})
