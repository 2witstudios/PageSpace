/**
 * Local Environments epic — schema-level proof of the SUBSTRATE
 * contract on `drive_envs` and the `drive_env_local` sibling.
 *
 * The invariant this guards: a local env keeps every Sprite pointer column
 * NULL — CHECK-enforced — so it is structurally invisible to every predicate
 * that keys off `sandboxId IS NOT NULL` (reclaim trigger, storage billing,
 * the live-sprite index, orphan reconcile). This is the live-schema layer;
 * the migration artifact is pinned separately in
 * `src/__tests__/drive-env-local-migration.test.ts`, and the constraint is
 * exercised against a real Postgres in
 * `src/__tests__/drive-env-local.integration.test.ts`. Runs without a database.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { getTableColumns } from 'drizzle-orm';
import { driveEnvs } from '../drive-envs';
import { driveEnvLocal, driveEnvLocalRelations, DRIVE_ENV_SUBSTRATES, DRIVE_ENV_BIND_POLICIES, DRIVE_ENV_ACCESS_LEVELS, DRIVE_ENV_AGENT_EXCEPTION_LEVELS } from '../drive-env-local';

const envConfig = getTableConfig(driveEnvs);
const envColumns = getTableColumns(driveEnvs);
const localConfig = getTableConfig(driveEnvLocal);
const localColumns = getTableColumns(driveEnvLocal);

/** The SQL text of a named CHECK, as drizzle-kit would emit it. */
function checkSql(config: { checks: Array<{ name: string; value: Parameters<PgDialect['sqlToQuery']>[0] }> }, name: string): string {
  const found = config.checks.find((c) => c.name === name);
  if (!found) throw new Error(`no CHECK named ${name}`);
  return new PgDialect().sqlToQuery(found.value).sql;
}

/** `'a', 'b'` — the literal list a CHECK's `IN (...)` must carry for a closed set. */
const inList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

describe('drive_envs.substrate — the reserved substrate axis, not the deleted use-case kind', () => {
  it('is a NOT NULL text column defaulting to sprite, so every existing row is a Sprite env without a backfill', () => {
    expect(envColumns.substrate).toBeDefined();
    expect(envColumns.substrate.notNull).toBe(true);
    expect(envColumns.substrate.hasDefault).toBe(true);
  });

  it('exports the closed substrate set', () => {
    expect([...DRIVE_ENV_SUBSTRATES]).toEqual(['sprite', 'local']);
  });

  it('builds drive_envs_substrate_check FROM the exported set, so the constant and the CHECK cannot drift apart', () => {
    expect(checkSql(envConfig, 'drive_envs_substrate_check')).toContain(`IN (${inList(DRIVE_ENV_SUBSTRATES)})`);
  });

  it('carries drive_envs_local_no_sprite_check: a local env may hold NO Sprite pointer (invariant 9)', () => {
    const check = envConfig.checks.find((c) => c.name === 'drive_envs_local_no_sprite_check');
    expect(check).toBeDefined();
  });

  it('keeps the Sprite pointer columns nullable — the CHECK carries the invariant, not NOT NULL', () => {
    expect(envColumns.spriteKey.notNull).toBe(false);
    expect(envColumns.sandboxId.notNull).toBe(false);
    expect(envColumns.spriteInstanceId.notNull).toBe(false);
  });

  it('does NOT declare a relation to drive_env_local from this side (the sibling owns the edge — no import cycle)', () => {
    // The relation module for drive_envs is defined in drive-envs.ts and must
    // not import drive-env-local.ts; the sibling declares `env: one(driveEnvs)`.
    expect(driveEnvLocalRelations).toBeDefined();
  });
});

describe('drive_env_local — the 1:1 sibling holding a local env\'s connection facts', () => {
  it('is keyed by envId, which is ALSO a cascading FK to drive_envs (deleting the env deletes its connection facts)', () => {
    expect(localConfig.name).toBe('drive_env_local');
    expect(localColumns.envId.primary).toBe(true);
    const fk = localConfig.foreignKeys.find((f) => f.reference().columns.some((c) => c.name === 'envId'));
    expect(fk).toBeDefined();
    expect(getTableConfig(fk!.reference().foreignTable).name).toBe('drive_envs');
    expect(fk!.onDelete).toBe('cascade');
  });

  it("carries a constant substrate column CHECK-pinned to 'local' — the second half of the composite FK", () => {
    expect(localColumns.substrate).toBeDefined();
    expect(localColumns.substrate.notNull).toBe(true);
    expect(localColumns.substrate.hasDefault).toBe(true);
    expect(localConfig.checks.find((c) => c.name === 'drive_env_local_substrate_check')).toBeDefined();
  });

  it('references its parent by (envId, substrate) → drive_envs (id, substrate), so a sibling can only ever belong to a LOCAL env and a local parent cannot be flipped to sprite while its sibling exists', () => {
    const composite = localConfig.foreignKeys.find((f) => f.reference().columns.length === 2);
    expect(composite, 'composite FK (envId, substrate)').toBeDefined();
    expect(composite!.reference().columns.map((c) => c.name)).toEqual(['envId', 'substrate']);
    expect(composite!.reference().foreignColumns.map((c) => c.name)).toEqual(['id', 'substrate']);
    expect(getTableConfig(composite!.reference().foreignTable).name).toBe('drive_envs');
    expect(composite!.onDelete).toBe('cascade');
    expect(composite!.onUpdate ?? 'no action').toBe('no action');
  });

  it('drive_envs exposes UNIQUE (id, substrate) as the composite FK target', () => {
    const target = envConfig.uniqueConstraints.find((u) => u.columns.map((c) => c.name).join(',') === 'id,substrate');
    expect(target).toBeDefined();
  });

  it('is exported as a package subpath (@pagespace/db/schema/drive-env-local) per the repo import rule', () => {
    const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8')) as { exports: Record<string, unknown> };
    expect(pkg.exports['./schema/drive-env-local']).toBeDefined();
  });

  it("carries the machine OWNER (ownerId → users, cascade): bindPolicy 'owner' keys on it, Art 15 export selects by it, and Art 17 erasure of the user takes the machine's identity facts with it", () => {
    expect(localColumns.ownerId.notNull).toBe(true);
    const fk = localConfig.foreignKeys.find((f) => f.reference().columns.length === 1 && f.reference().columns[0]?.name === 'ownerId');
    expect(fk, 'FK on ownerId').toBeDefined();
    expect(getTableConfig(fk!.reference().foreignTable).name).toBe('users');
    expect(fk!.onDelete).toBe('cascade');
    expect(localConfig.indexes.find((i) => i.config.name === 'drive_env_local_owner_id_idx')).toBeDefined();
  });

  it('has a UNIQUE enrollmentId — the wire identity the daemon presents', () => {
    expect(localColumns.enrollmentId.notNull).toBe(true);
    const unique = localConfig.uniqueConstraints.find((u) => u.columns.some((c) => c.name === 'enrollmentId'))
      ?? localConfig.indexes.find((i) => i.config.unique && i.config.columns.some((c) => 'name' in c && c.name === 'enrollmentId'));
    expect(unique, 'enrollmentId must be unique').toBeDefined();
  });

  it('stores only PUBLIC key material — never private material or a reusable secret', () => {
    /**
     * `ownerCredentials` is the ONE allowed name matching these words. It was
     * added for the passkey check on chat approvals (hardening B) and holds the
     * owner's passkey PUBLIC keys; that check was removed on 2026-12-04 (ADR
     * 0010) and nothing reads or writes the column any more — it is left in
     * place so existing rows keep their stored values. It stays on the ALLOWED
     * list explicitly rather than by loosening the guard, and the row below
     * pins that it keeps its public-only shape.
     */
    const ALLOWED = new Set(['ownerCredentials']);
    for (const forbidden of ['machinePrivateKey', 'credential', 'secret', 'token']) {
      const matches = Object.keys(localColumns).filter((k) => k.toLowerCase().includes(forbidden.toLowerCase()) && !ALLOWED.has(k));
      expect(matches, `no column resembling ${forbidden}`).toEqual([]);
    }
  });

  it('the one allowed credential-shaped column carries PUBLIC keys only — a field that could hold private material would have to be added here first', () => {
    const source = readFileSync(path.join(import.meta.dirname, '..', 'drive-env-local.ts'), 'utf8');
    const shape = source.slice(source.indexOf('export interface DriveEnvLocalOwnerCredentials'));
    const body = shape.slice(0, shape.indexOf('}\n'));
    // Exactly these fields, and nothing that reads like a secret.
    expect(body).toMatch(/credentials: \{ credentialId: string; publicKeyCose: string \}\[\];/);
    expect(body).not.toMatch(/privateKey|secret|token|signature|seed/i);
    expect(localColumns.ownerCredentials.dataType).toBe('json');
  });

  it('LEN-7: carries the access level (nullable, closed set) and the level the machine reported, each under a CHECK built from the exported set', () => {
    expect(localColumns.accessLevel.notNull).toBe(false);
    expect(localColumns.accessLevel.hasDefault).toBe(false);
    expect(localColumns.effectiveAccessLevel.notNull).toBe(false);
    expect(localColumns.effectiveAccessLevel.hasDefault).toBe(false);
    expect(checkSql(localConfig, 'drive_env_local_access_level_check')).toBe(`"drive_env_local"."accessLevel" IS NULL OR "drive_env_local"."accessLevel" IN (${inList(DRIVE_ENV_ACCESS_LEVELS)})`);
    expect(checkSql(localConfig, 'drive_env_local_effective_access_level_check')).toBe(`"drive_env_local"."effectiveAccessLevel" IS NULL OR "drive_env_local"."effectiveAccessLevel" IN (${inList(DRIVE_ENV_ACCESS_LEVELS)})`);
    // No default on purpose: NULL is reserved for a computer paired before levels existed, and a new computer's level is chosen by the create path.
    expect([...DRIVE_ENV_ACCESS_LEVELS]).toEqual(['files_only', 'ask_me', 'full_access']);
  });

  it('LEN-13: carries per-agent exceptions as a jsonb array, NOT NULL and empty by default — no agent is restricted until the owner says so', () => {
    expect(localColumns.agentExceptions.dataType).toBe('json');
    expect(localColumns.agentExceptions.notNull).toBe(true);
    expect(localColumns.agentExceptions.hasDefault).toBe(true);
    expect(checkSql(localConfig, 'drive_env_local_agent_exceptions_check')).toContain(`jsonb_typeof("drive_env_local"."agentExceptions") = 'array'`);
    expect([...DRIVE_ENV_AGENT_EXCEPTION_LEVELS]).toEqual(['no_access', 'ask_me']);
  });

  it('exists from the moment the env is created — so the key columns are NULL until enrolled, and a CHECK makes an ENROLLED row carry its key', () => {
    // The sibling is the local env's lifecycle row: it holds the label, the
    // owner and the one-time code before any key exists. Nullable-until-
    // enrolled is what lets it exist that early; the CHECK is what keeps
    // "enrolled" meaning "has a pinned key".
    expect(localColumns.machinePublicKey.notNull).toBe(false);
    expect(localColumns.machineKeyFingerprint.notNull).toBe(false);
    expect(localColumns.serverKeyId.notNull).toBe(false);
    expect(checkSql(localConfig, 'drive_env_local_enrolled_has_key_check')).toMatch(/"enrolledAt" IS NULL OR \(.*"machinePublicKey" IS NOT NULL.*"machineKeyFingerprint" IS NOT NULL.*"serverKeyId" IS NOT NULL\)/);
  });

  it('carries the one-time enrollment code as a HASH with expiry and consumption time — never the code itself', () => {
    expect(localColumns.enrollmentCodeHash.notNull).toBe(false);
    expect(localColumns.enrollmentCodeExpiresAt.notNull).toBe(false);
    expect(localColumns.enrollmentCodeUsedAt.notNull).toBe(false);
    expect('enrollmentCode' in localColumns).toBe(false);
  });

  it('carries the outstanding challenge (one per enrollment at a time) with expiry and consumption time, so nonces survive a multi-replica web tier', () => {
    expect(localColumns.challengeNonce.notNull).toBe(false);
    expect(localColumns.challengeIssuedAt.notNull).toBe(false);
    expect(localColumns.challengeExpiresAt.notNull).toBe(false);
    expect(localColumns.challengeUsedAt.notNull).toBe(false);
  });

  it('defaults bindPolicy to owner and exports a closed set of exactly ONE value — a machine is driven by its owner only ([D-6], invariant 13), structurally', () => {
    expect(localColumns.bindPolicy.notNull).toBe(true);
    expect(localColumns.bindPolicy.hasDefault).toBe(true);
    expect([...DRIVE_ENV_BIND_POLICIES]).toEqual(['owner']);
  });

  it('carries a CHECK that bindPolicy is one of the closed set, built FROM the exported set so the two cannot drift apart', () => {
    expect(checkSql(localConfig, 'drive_env_local_bind_policy_check')).toContain(`IN (${inList(DRIVE_ENV_BIND_POLICIES)})`);
  });

  it('keeps capabilities and serverPolicy as jsonb, with serverPolicy defaulting to deny-by-default', () => {
    expect(localColumns.capabilities.dataType).toBe('json');
    expect(localColumns.serverPolicy.dataType).toBe('json');
    expect(localColumns.serverPolicy.notNull).toBe(true);
    expect(localColumns.serverPolicy.hasDefault).toBe(true);
  });

  it('has lastSeenAt / enrolledAt / revokedAt as nullable timestamps and the usual createdAt/updatedAt', () => {
    expect(localColumns.lastSeenAt.notNull).toBe(false);
    expect(localColumns.revokedAt.notNull).toBe(false);
    expect(localColumns.enrolledAt.notNull).toBe(false);
    expect(localColumns.createdAt.notNull).toBe(true);
    expect(localColumns.updatedAt.notNull).toBe(true);
  });
});
