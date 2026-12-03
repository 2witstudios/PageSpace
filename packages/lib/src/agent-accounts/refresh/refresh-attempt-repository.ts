/**
 * The refresh worker's attempt ledger (L3·G3) — I/O only, in the plane's own
 * metadata store (one row per account, scoped by credential version). It
 * stores the `RefreshAttemptFact` that `nextRefreshAttempt` produced and hands
 * it back to `decideRefresh`; what a fact MEANS is decided there. `null`
 * deletes the row (a successful refresh). No material ever reaches it.
 * During rollout a longer Retry-After from an old worker still applies to
 * the exact credential version pinned by the handoff migration.
 */
import type { Pool } from 'pg';
import type { CredentialVersion } from '@pagespace/db/schema/agent-accounts';
import type { SecretRef } from '../store/store-adapter';
import type { RefreshAttemptFact } from './decide-refresh';

export type RefreshAttemptLedger = {
  readonly read: (ref: SecretRef, version: CredentialVersion) => Promise<RefreshAttemptFact | null>;
  readonly write: (input: { readonly ref: SecretRef; readonly version: CredentialVersion; readonly fact: RefreshAttemptFact | null }) => Promise<void>;
};

type AttemptRow = {
  readonly attempt_at: string | number;
  readonly consecutive_failures: number;
  readonly retry_at: string | number | null;
  readonly rotation_replayed: boolean;
};

export function createRefreshAttemptRepository({ pool }: { readonly pool: Pick<Pool, 'query'> }): RefreshAttemptLedger {
  return {
    async read(ref, version) {
      const result = await pool.query(
        `SELECT max(attempt_at) AS attempt_at, max(consecutive_failures) AS consecutive_failures,
                max(retry_at) AS retry_at, bool_or(rotation_replayed) AS rotation_replayed
         FROM (
           SELECT attempt_at, consecutive_failures, retry_at, rotation_replayed
           FROM agent_account_versioned_refresh_attempts
           WHERE tenant_id = $1 AND account_id = $2 AND credential_version = $3
           UNION ALL
           SELECT legacy.attempt_at, legacy.consecutive_failures, legacy.retry_at, legacy.rotation_replayed
           FROM agent_account_refresh_attempts AS legacy
           JOIN agent_account_refresh_handoff_versions AS handoff USING (tenant_id, account_id)
           JOIN agent_account_secret_versions AS stored USING (tenant_id, account_id)
           WHERE legacy.tenant_id = $1 AND legacy.account_id = $2 AND handoff.credential_version = $3
             AND stored.kind = 'oauth2' AND stored.current_version = $3
             AND stored.revoked_at IS NULL AND stored.pending_version IS NULL AND legacy.retry_at IS NOT NULL
             AND (stored.rotated_at IS NULL OR legacy.attempt_at >= floor(extract(epoch FROM stored.rotated_at) * 1000))
         ) AS attempts
         HAVING count(*) > 0`,
        [ref.tenantId, ref.accountId, version],
      );
      const row = result.rows[0] as AttemptRow | undefined;
      if (row === undefined) return null;
      return {
        at: Number(row.attempt_at),
        consecutiveFailures: row.consecutive_failures,
        retryAt: row.retry_at === null ? null : Number(row.retry_at),
        rotationReplayed: row.rotation_replayed,
      };
    },

    async write({ ref, version, fact }) {
      if (fact === null) {
        await pool.query('DELETE FROM agent_account_versioned_refresh_attempts WHERE tenant_id = $1 AND account_id = $2 AND credential_version <= $3', [ref.tenantId, ref.accountId, version]);
        return;
      }
      await pool.query(
        `INSERT INTO agent_account_versioned_refresh_attempts (tenant_id, account_id, credential_version, attempt_at, consecutive_failures, retry_at, rotation_replayed)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (tenant_id, account_id) DO UPDATE
           SET credential_version = EXCLUDED.credential_version, attempt_at = EXCLUDED.attempt_at, consecutive_failures = EXCLUDED.consecutive_failures,
               retry_at = EXCLUDED.retry_at, rotation_replayed = EXCLUDED.rotation_replayed
         WHERE agent_account_versioned_refresh_attempts.credential_version <= EXCLUDED.credential_version`,
        [ref.tenantId, ref.accountId, version, fact.at, fact.consecutiveFailures, fact.retryAt, fact.rotationReplayed],
      );
    },
  };
}
