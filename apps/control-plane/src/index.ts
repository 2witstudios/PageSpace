import './instrument'
import * as Sentry from '@sentry/node'
import { setupErrorHandlers } from '@pagespace/lib/logging/logger-config'
import { createApp } from './app'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import Stripe from 'stripe'
import { createTenantRepository, type TenantDb } from './repositories/tenant-repository'
import { createProvisioningEngine, createTenantLifecycle, createShellExecutor, createAdminSeeder, createTenantAccess, alertOperators, describeError, failInterruptedProvisions } from './services'
import { mkdir, writeFile } from 'node:fs/promises'

// control-plane's first-ever crash visibility of any kind — until now it had
// no process.on(...) handler at all, so an uncaught exception just killed
// the process silently.
setupErrorHandlers(async (error) => {
  Sentry.captureException(error)
  await Sentry.flush(2000)
})

// The explicit process.exit(1) paths below (bad config, DB connect failure,
// listen failure) are the most common real-world startup failures — but they
// exit directly rather than throwing, so setupErrorHandlers' uncaughtException
// listener never sees them. Report + flush here too, or the "first-ever crash
// visibility" this PR adds would miss exactly the failures ops hits most.
async function reportFatalAndExit(message: string, error?: unknown): Promise<never> {
  console.error(message, error ?? '')
  Sentry.captureException(error instanceof Error ? error : new Error(message))
  await Sentry.flush(2000)
  process.exit(1)
}

// Any number that nothing else locks in the control plane's database
const PROVISIONER_LOCK = 3_230_001

async function start(PORT: number, DATABASE_URL: string) {
  const sql = postgres(DATABASE_URL)
  const db = drizzle(sql)
  const repo = createTenantRepository(db as unknown as TenantDb)
  const executor = createShellExecutor()

  const basePath = process.env.TENANTS_BASE_PATH || '/opt/pagespace/tenants'
  const scriptsPath = process.env.SCRIPTS_PATH || '/opt/pagespace/scripts'
  const composePath = process.env.COMPOSE_PATH || '/opt/pagespace/docker-compose.tenant.yml'

  const fsAdapter = {
    async mkdir(path: string, options?: { recursive?: boolean }) {
      await mkdir(path, options)
    },
    writeFile,
  }

  const { pollHealth, runSql } = createTenantAccess({ executor, composePath, basePath })
  const seeder = createAdminSeeder({ runSql })

  const provisioningEngine = createProvisioningEngine({
    repo, executor, fs: fsAdapter, seeder, pollHealth,
    basePath, scriptsPath, composePath,
  })

  const lifecycle = createTenantLifecycle({
    repo, executor, pollHealth,
    composePath, basePath,
  })

  // Stripe client — optional, only if STRIPE_SECRET_KEY is configured
  const stripeSecretKey = process.env.STRIPE_SECRET_KEY
  const stripe = stripeSecretKey
    ? new Stripe(stripeSecretKey, { apiVersion: '2026-02-25.clover' })
    : undefined

  // Map tier names to real Stripe price IDs from environment
  const priceMap: Record<string, string> = {}
  if (process.env.STRIPE_PRICE_FREE) priceMap.free = process.env.STRIPE_PRICE_FREE
  if (process.env.STRIPE_PRICE_PRO) priceMap.pro = process.env.STRIPE_PRICE_PRO
  if (process.env.STRIPE_PRICE_BUSINESS) priceMap.business = process.env.STRIPE_PRICE_BUSINESS
  if (process.env.STRIPE_PRICE_ENTERPRISE) priceMap.enterprise = process.env.STRIPE_PRICE_ENTERPRISE

  const app = createApp({
    logger: true,
    repo,
    provisioningEngine,
    lifecycle,
    stripe,
    priceMap,
  })

  // Verify database connectivity before accepting traffic
  await sql`SELECT 1`

  await app.listen({ port: PORT, host: '0.0.0.0' })
  console.log(`Control plane listening on port ${PORT}`)

  // During a deploy the old process can still be provisioning beside this one. It holds the lock until
  // it exits and its connection closes; this one then holds it, on a connection it never gives back.
  try {
    const connection = await sql.reserve()
    await connection`SELECT pg_advisory_lock(${PROVISIONER_LOCK})`
    await failInterruptedProvisions({ repo, provisioningEngine, alertOperators })
  } catch (error) {
    console.error('Could not look for provisions cut off by a restart:', describeError(error))
    alertOperators('Could not look for provisions cut off by a restart of the control plane', {})
  }
}

async function main() {
  const PORT = parseInt(process.env.CONTROL_PLANE_PORT || '3010', 10)
  if (Number.isNaN(PORT) || PORT < 1 || PORT > 65535) {
    await reportFatalAndExit(`Invalid CONTROL_PLANE_PORT: ${process.env.CONTROL_PLANE_PORT}`)
    return
  }

  const DATABASE_URL = process.env.CONTROL_PLANE_DATABASE_URL
  if (!DATABASE_URL) {
    await reportFatalAndExit('CONTROL_PLANE_DATABASE_URL is required')
    return
  }

  await start(PORT, DATABASE_URL)
}

main().catch((err) => reportFatalAndExit('Failed to start control plane:', err))
