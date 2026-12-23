import { createId } from '@paralleldrive/cuid2'

export type SeedInput = {
  slug: string
  ownerEmail: string
}

export type SeedResult = {
  email: string
  alreadyExisted: boolean
}

type AdminSeederDeps = {
  /** Runs SQL in the tenant's database; values are written as :'name'. */
  runSql: (slug: string, sql: string, values: Record<string, string>) => Promise<string>
}

export function createAdminSeeder(deps: AdminSeederDeps) {
  return {
    async seed(input: SeedInput): Promise<SeedResult> {
      const email = input.ownerEmail.toLowerCase().trim()

      // Seed PLAINTEXT deliberately, and do NOT compute `emailBidx` here.
      //
      // This runs in the control-plane process but writes into the *tenant*
      // database, whose `ENCRYPTION_KEY` is generated per-tenant and lives in
      // the tenant web service — the control-plane doesn't have it. Deriving a
      // blind index / ciphertext from the control-plane's own env would write
      // values keyed to the wrong key, and the tenant app could then neither
      // match by `emailBidx` nor decrypt the email (silent admin lockout).
      // Plaintext + NULL `emailBidx` is safe: the tenant app's dual-lookup
      // (`buildUserEmailMatch`) falls back to the plaintext `email` column, and
      // it (re)computes `emailBidx`/ciphertext with the correct tenant key on
      // the next write to this user. Passwordless by design — the admin enrolls
      // a passkey or uses a magic link on first sign-in.
      // Match case-insensitively (`lower(email)`) so re-runs stay idempotent
      // even for tenants whose admin row was seeded before this normalization
      // landed — the old seeder inserted `ownerEmail` verbatim, so a legacy row
      // may hold mixed case (e.g. `Owner@ACME.com`). Postgres `text` equality is
      // case-sensitive, so a plain `email = $1` on the lowercased value would
      // miss that row and insert a duplicate admin.
      //
      // `subscriptionTier` is deliberately NOT seeded — it stays at the column
      // default (`free`) and that is correct, not an omission.
      //
      // A tenant has no Stripe path (`isBillingEnabled()` is false for it) and
      // nothing in the tenant app ever writes or reconciles that column, so any
      // value written here would be a number no process maintains — a stale
      // entitlement record that reads like a purchase. Every tenant-side gate
      // that used to consult it now resolves the payer's EFFECTIVE tier through
      // `resolveEffectiveSandboxTier` (packages/lib/src/billing/sandbox-eligibility.ts),
      // which treats tenant mode itself as the entitlement. Storage limits have
      // worked this way for longer (`getStorageConfigFromSubscription`).
      //
      // So: do not "fix" tenant capability by seeding a tier here, and do not
      // thread `request.tier` through provisioning to this insert. The gate no
      // longer reads it; a seeded value would only mislead the next reader.
      const inserted = await deps.runSql(
        input.slug,
        `WITH inserted AS (
           INSERT INTO users (id, email, name, role, "emailVerified")
           SELECT :'id', :'email', 'Admin', 'admin', now()
           WHERE NOT EXISTS (SELECT 1 FROM users WHERE lower(email) = :'email')
           RETURNING 1
         )
         SELECT count(*) FROM inserted`,
        { id: createId(), email }
      )

      if (inserted !== '0' && inserted !== '1') {
        throw new Error(`Seeding the admin of "${input.slug}" gave an unexpected answer`)
      }
      return { email, alreadyExisted: inserted === '0' }
    },
  }
}
