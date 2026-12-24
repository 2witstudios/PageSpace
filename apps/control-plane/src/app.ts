import Fastify from 'fastify'
import * as Sentry from '@sentry/node'
import { healthRoute, tenantRoutes, stripeWebhookRoute, billingRoutes } from './routes'
import { trimAddress, trimAddresses, trimReport } from '@pagespace/lib/observability/trim-addresses'
import { apiKeyAuth } from './middleware/api-key-auth'
import type { TenantRouteDeps } from './routes/tenants'
import type { StripeWebhookDeps } from './routes/stripe-webhooks'
import { alertOperators as alertThroughSentry, type AlertOperators } from './services/operator-alert'

type StripeClient = {
  webhooks: {
    constructEvent: (body: string, signature: string, secret: string) => unknown
  }
  checkout?: {
    sessions: {
      create: (params: Record<string, unknown>) => Promise<{ id: string; url: string | null }>
    }
  }
  billingPortal?: {
    sessions: {
      create: (params: Record<string, unknown>) => Promise<{ id: string; url: string }>
    }
  }
}

type WebhookRepo = {
  getTenantByStripeSubscription(subscriptionId: string): Promise<Record<string, unknown> | null>
  recordEvent(tenantId: string, eventType: string, metadata?: unknown): Promise<void>
}

export type AppDeps = {
  logger?: boolean
  stripe?: StripeClient
  priceMap?: Record<string, string>
  repo?: TenantRouteDeps['repo'] & Partial<WebhookRepo>
  provisioningEngine?: TenantRouteDeps['provisioningEngine'] & StripeWebhookDeps['provisioningEngine']
  lifecycle?: TenantRouteDeps['lifecycle']
  alertOperators?: AlertOperators
}

/** Fastify's own log lines, with every address shortened the way error reports do it. */
const SHORT_ADDRESSES = {
  serializers: {
    req: (request: { method: string; url: string; host?: string; ip: string }) =>
      ({ method: request.method, url: trimAddress(request.url), host: request.host, remoteAddress: request.ip }),
    err: (error: Error & { code?: string; statusCode?: number }) =>
      trimReport({ type: error.name, message: error.message, stack: error.stack ?? '', code: error.code, statusCode: error.statusCode }),
  },
  hooks: {
    logMethod(this: unknown, args: unknown[], method: (...args: unknown[]) => void) {
      method.apply(this, args.map((arg) => (typeof arg === 'string' ? trimAddresses(arg) : arg)))
    },
  },
}

export function createApp({
  logger = false, repo, provisioningEngine, lifecycle, stripe, priceMap,
  alertOperators = alertThroughSentry,
}: AppDeps = {}) {
  const app = Fastify({ logger: logger && SHORT_ADDRESSES })
  Sentry.setupFastifyErrorHandler(app)

  app.register(apiKeyAuth)
  app.register(healthRoute)

  if (repo && provisioningEngine && lifecycle) {
    app.register(tenantRoutes, { repo, provisioningEngine, lifecycle, alertOperators })

    if (stripe && repo.recordEvent) {
      const webhookRepo = repo as TenantRouteDeps['repo'] & WebhookRepo
      app.register(stripeWebhookRoute, { stripe, repo: webhookRepo, provisioningEngine, lifecycle, alertOperators })
    }
  }

  if (repo && provisioningEngine && stripe?.checkout && stripe.billingPortal) {
    app.register(billingRoutes, {
      stripe: stripe as Required<Pick<StripeClient, 'checkout' | 'billingPortal'>>,
      repo,
      stackExists: provisioningEngine.stackExists,
      priceMap: priceMap ?? {},
    })
  }

  return app
}
