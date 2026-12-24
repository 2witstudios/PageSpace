import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import type { AlertOperators } from '../services/operator-alert'
import { provisionPaidTenant, type PaidProvisioningDeps } from '../services/paid-provisioning'
import { describeError } from '../services/describe-error'

export type StripeWebhookDeps = {
  stripe: {
    webhooks: {
      constructEvent: (body: string, signature: string, secret: string) => unknown
    }
  }
  repo: {
    getTenantByStripeSubscription(subscriptionId: string): Promise<Record<string, unknown> | null>
    recordEvent(tenantId: string, eventType: string, metadata?: unknown): Promise<void>
  }
  provisioningEngine: PaidProvisioningDeps['provisioningEngine']
  alertOperators: AlertOperators
  lifecycle: {
    suspend(slug: string): Promise<void>
    resume(slug: string): Promise<void>
  }
}

type CheckoutSession = {
  mode: string
  customer: string
  subscription: string
  customer_email: string | null
  customer_details?: { email: string | null } | null
  metadata: { slug?: string; tier?: string } | null
}

type Subscription = {
  id: string
  customer: string
  status?: string
}

type Invoice = {
  subscription: string
  attempt_count: number
}

type StripeEvent = {
  type: string
  data: { object: unknown }
}

// A failed tenant has its payment recorded too, and suspending it would fail each time Stripe retries
const NOTHING_TO_SUSPEND = new Set(['suspended', 'failed', 'destroying', 'destroyed'])

export async function stripeWebhookRoute(app: FastifyInstance, deps: StripeWebhookDeps) {
  const { stripe, repo, provisioningEngine, lifecycle, alertOperators } = deps

  // Override the default JSON parser to keep the raw body for Stripe signature verification
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    done(null, body)
  })

  app.post('/api/webhooks/stripe', async (request: FastifyRequest, reply: FastifyReply) => {
    const signature = request.headers['stripe-signature'] as string | undefined
    if (!signature) {
      return reply.status(400).send({ error: 'Missing stripe-signature header' })
    }

    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET
    if (!webhookSecret) {
      request.log.error('STRIPE_WEBHOOK_SECRET not configured')
      return reply.status(500).send({ error: 'Webhook secret not configured' })
    }

    let event: StripeEvent
    try {
      event = stripe.webhooks.constructEvent(
        request.body as string,
        signature,
        webhookSecret
      ) as StripeEvent
    } catch {
      return reply.status(400).send({ error: 'Invalid webhook signature' })
    }

    try {
      switch (event.type) {
        case 'checkout.session.completed':
          await handleCheckoutCompleted(event.data.object as CheckoutSession, request)
          break
        case 'customer.subscription.deleted':
          await handleSubscriptionDeleted(event.data.object as Subscription, request)
          break
        case 'invoice.payment_failed':
          await handlePaymentFailed(event.data.object as Invoice, request)
          break
        case 'customer.subscription.updated':
          await handleSubscriptionUpdated(event.data.object as Subscription, request)
          break
        default:
          break
      }
    } catch (error) {
      request.log.error({ error: describeError(error), eventType: event.type }, 'webhook handler failed')
      return reply.status(500).send({ error: 'Webhook processing failed' })
    }

    return reply.status(200).send({ received: true })
  })

  async function handleCheckoutCompleted(session: CheckoutSession, request: FastifyRequest) {
    // Stripe sends every checkout of the account here, and apps/web sells credit packs through the same
    // one. A tenant's is a subscription with a slug: POST /api/billing/checkout always sets it.
    const slug = session.metadata?.slug
    if (session.mode !== 'subscription' || !slug) {
      request.log.info({ mode: session.mode }, 'checkout is not for a tenant, skipping')
      return
    }

    const payment = { slug, stripeCustomerId: session.customer, stripeSubscriptionId: session.subscription }
    const ownerEmail = session.customer_email ?? session.customer_details?.email
    if (!ownerEmail) {
      request.log.error(payment, 'paid checkout has no email')
      alertOperators('A customer paid, but the checkout has no email to provision with', payment)
      return
    }

    // Stripe gives up on an answer after seconds, and a provision takes minutes, so this answers once
    // the tenant is recorded. Rejecting makes Stripe send the event again.
    await provisionPaidTenant(
      { repo, provisioningEngine, alertOperators },
      { ...payment, name: slug, ownerEmail, tier: session.metadata?.tier || 'pro' },
      request.log
    )
  }

  async function handleSubscriptionDeleted(subscription: Subscription, request: FastifyRequest) {
    const tenant = await repo.getTenantByStripeSubscription(subscription.id)
    if (!tenant) return

    if (NOTHING_TO_SUSPEND.has(tenant.status as string)) {
      request.log.info({ slug: tenant.slug }, 'subscription.deleted: nothing to suspend, skipping')
      return
    }

    await lifecycle.suspend(tenant.slug as string)
    request.log.info({ slug: tenant.slug }, 'tenant suspended via subscription deletion')
  }

  async function handlePaymentFailed(invoice: Invoice, request: FastifyRequest) {
    const tenant = await repo.getTenantByStripeSubscription(invoice.subscription)
    if (!tenant) return

    if (invoice.attempt_count >= 3) {
      if (NOTHING_TO_SUSPEND.has(tenant.status as string)) {
        request.log.info({ slug: tenant.slug }, 'payment_failed: nothing to suspend, skipping')
        return
      }
      await lifecycle.suspend(tenant.slug as string)
      request.log.info({ slug: tenant.slug, attemptCount: invoice.attempt_count }, 'tenant suspended via payment failure')
    } else {
      await repo.recordEvent(tenant.id as string, 'payment_failed', {
        attemptCount: invoice.attempt_count,
      })
      request.log.info({ slug: tenant.slug, attemptCount: invoice.attempt_count }, 'payment failure recorded')
    }
  }

  async function handleSubscriptionUpdated(subscription: Subscription, request: FastifyRequest) {
    if (subscription.status !== 'active') return

    const tenant = await repo.getTenantByStripeSubscription(subscription.id)
    if (!tenant) return

    if (tenant.status === 'suspended') {
      await lifecycle.resume(tenant.slug as string)
      request.log.info({ slug: tenant.slug }, 'tenant resumed via subscription recovery')
    }
  }
}
