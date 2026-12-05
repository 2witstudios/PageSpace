import { pgTable, text, timestamp, jsonb, check, unique, foreignKey, index } from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { users } from './auth';
import { driveEnvs, DRIVE_ENV_SUBSTRATES, sqlStringList } from './drive-envs';

export { DRIVE_ENV_SUBSTRATES };

/**
 * Local Environment connection facts — the 1:1 sibling of a `drive_envs` row
 * whose `substrate = 'local'` (Local Environments epic).
 *
 * A local env is the user's OWN machine, reached through the zero-trust bridge
 * (`packages/lib/src/env-bridge/`). Everything Sprite-shaped stays on
 * `drive_envs` and stays NULL for a local row (CHECK-enforced there); the facts
 * that only a bridged machine has live here, so they never clutter the Sprite
 * row or the crons' table scans:
 *
 * - **The sibling relationship is a DATABASE fact, both ways.** `envId` is the
 *   PK, but the FK is COMPOSITE: `(envId, substrate) → drive_envs (id,
 *   substrate)`, with this table's `substrate` pinned to `'local'` by CHECK.
 *   So a sibling can never attach to a Sprite env (no `(id, 'local')` row to
 *   reference), and a local env can never be flipped to `'sprite'` while its
 *   sibling exists (the referencing row would dangle — 23503). No trigger to
 *   forget, and deleting the env still cascades.
 * - **The machine has an OWNER (`ownerId`).** The enrolling user, as a real FK
 *   with cascade — see the column docblock for the three things that key on it.
 * - **Identity is MACHINE-HELD.** The daemon generates an Ed25519 keypair at
 *   enrollment; the private key never leaves the machine's keychain. This row
 *   stores only the PUBLIC key, its fingerprint (pinned on every handshake),
 *   and which server signing key the machine pinned in return. There is
 *   deliberately no credential, token or secret column: a leaked row must be
 *   worth nothing (epic invariant 2).
 * - **`serverPolicy` is deny-by-default.** The drive's allow-set for this env
 *   (`{ ops, checkpoint }`), intersected on the server with what the machine
 *   advertised and — independently — re-checked by the machine's own policy;
 *   the server is necessary, never sufficient (invariant 4).
 * - **`bindPolicy` is `'owner'`, and that is the whole closed set.** A machine
 *   is driven by its OWNER only ([D-6], invariant 13) — the enrolling user
 *   binds, approves, stops and edits policy; drive admins keep Delete and
 *   Revoke and never get Bind. The values that would have widened it
 *   (`admins`, `members`) were REMOVED from the CHECK in 0393 rather than
 *   hidden, so the row cannot hold them; the pure gate is `decideBind` in
 *   `env-bridge`, which denies any other value as drift.
 * - **Stop is a stamp, not a deletion.** `pausedAt` (GA wave 3) pauses the
 *   env's GRANTS at the signing gate (`decideSign` → `paused`) and nothing
 *   else: identity, policy and connection survive, and Resume clears it. It
 *   is the owner's alone, like the policy.
 * - **No stored connection status.** `connected|connecting|disconnected` is
 *   derived from `lastSeenAt` plus the live socket registry, the way an env's
 *   Sprite status is derived from its pointers — a cached status is a lie
 *   waiting for a crash.
 *
 * The relation edge lives on THIS side only — `drive-envs.ts` must not import
 * this module (it already imports the other way for the FK; see its docblock
 * on the sessions edge for the same rule).
 */
export const DRIVE_ENV_BIND_POLICIES = ['owner'] as const;
export type DriveEnvBindPolicy = (typeof DRIVE_ENV_BIND_POLICIES)[number];

/** What the machine advertised in its last `hello`. Mirrors `AdvertisedCapabilities` in `env-bridge`. */
export interface DriveEnvLocalCapabilities {
  shell: boolean;
  pty: boolean;
  fs: boolean;
  checkpoint: boolean;
}

/** The drive's allow-set for this env. Mirrors `AllowedOperations` in `env-bridge`. */
export interface DriveEnvLocalServerPolicy {
  ops: string[];
  checkpoint: boolean;
}

/**
 * The closed set of access levels a computer may carry (LEN-7). Declared here
 * AND in the pure core (`ACCESS_LEVELS` in `packages/lib/src/env-bridge/access-level.ts`)
 * rather than imported — this package must not depend on that one — and a
 * test pins the two declarations equal, exactly as `DRIVE_ENV_SUBSTRATES` is.
 */
export const DRIVE_ENV_ACCESS_LEVELS = ['files_only', 'ask_me', 'full_access'] as const;
export type DriveEnvAccessLevel = (typeof DRIVE_ENV_ACCESS_LEVELS)[number];

/** The closed set of per-agent exception levels (LEN-13). An exception can only lower: Full access is not in it. */
export const DRIVE_ENV_AGENT_EXCEPTION_LEVELS = ['no_access', 'ask_me'] as const;
export type DriveEnvAgentExceptionLevel = (typeof DRIVE_ENV_AGENT_EXCEPTION_LEVELS)[number];

/**
 * One per-agent exception on a computer (LEN-13): `global` names the global
 * assistant, `page` one custom agent page. Stored as a jsonb array on the
 * computer's row; written only through the validated owner-only route.
 */
export type DriveEnvAgentException = { agent: 'global'; level: DriveEnvAgentExceptionLevel } | { agent: 'page'; pageId: string; level: DriveEnvAgentExceptionLevel };
/**
 * The owner's passkeys as they were pinned at enrolment, for the passkey check
 * on chat approvals that existed until 2026-12 (ADR 0010). NOTHING reads this
 * column any more and nothing writes it: a click is trusted on the signed-in
 * session. The column is deliberately left in place so existing rows keep
 * their stored values and no migration has to touch them; a later cleanup may
 * drop it. Mirrors the old `PinnedOwnerApproval` shape.
 */
export interface DriveEnvLocalOwnerCredentials {
  /** The WebAuthn relying-party id assertions had to be made under. */
  rpId: string;
  /** The origin assertions had to be made from. */
  origin: string;
  credentials: { credentialId: string; publicKeyCose: string }[];
}

export const driveEnvLocal = pgTable('drive_env_local', {
  /** PK; also the first column of the composite FK to the env this row describes. */
  envId: text('envId').primaryKey(),

  /**
   * Constant `'local'`, CHECK-pinned. Exists ONLY to be the second column of
   * the composite FK, which is what ties this row to a LOCAL parent at the
   * database level.
   */
  substrate: text('substrate').notNull().default('local'),

  /**
   * The user whose MACHINE this is — the one who enrolled it. NOT audit-only,
   * unlike `drive_envs.createdBy`: `bindPolicy = 'owner'` keys on it
   * (`decideBind`), the Art 15 export selects the subject's machines by it,
   * and Art 17 erasure of the user cascades the machine's identity facts away
   * with them. The env row itself survives as a dead local env (it belongs to
   * the drive), which is the same shape as a Sprite env whose VM is gone.
   */
  ownerId: text('ownerId')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),

  /** Human name of the machine ("jono-macstudio"). A label, never an address. */
  label: text('label').notNull(),

  /** Durable enrollment identity — the wire id the daemon presents. Unique across all envs. */
  enrollmentId: text('enrollmentId').notNull(),

  // ---------------------------------------------------------------------------
  // This row exists from the moment the env is CREATED, before any machine has
  // a key: it carries the label, the owner and the one-time code. So the key
  // columns are NULL until enrollment completes, and
  // `drive_env_local_enrolled_has_key_check` is what keeps "enrolled" meaning
  // "has a pinned key" — an `enrolledAt` can never be set without all three.
  // ---------------------------------------------------------------------------

  /** The machine's Ed25519 PUBLIC key (SPKI, base64). The private half never leaves the machine. NULL until enrolled. */
  machinePublicKey: text('machinePublicKey'),

  /** Fingerprint of `machinePublicKey`, pinned and re-checked on every handshake. NULL until enrolled. */
  machineKeyFingerprint: text('machineKeyFingerprint'),

  /** Which server signing key the machine pinned at enrollment (for rotation). NULL until enrolled. */
  serverKeyId: text('serverKeyId'),

  /**
   * The one-time enrollment code, as a HASH (`verifyEnrollmentCode` in
   * `env-bridge`); the code itself is shown to the user once and never stored.
   * `enrollmentCodeUsedAt` is set in the same update that pins the key, so a
   * second presentation is refused as `used`.
   */
  enrollmentCodeHash: text('enrollmentCodeHash'),
  enrollmentCodeExpiresAt: timestamp('enrollmentCodeExpiresAt', { mode: 'date' }),
  enrollmentCodeUsedAt: timestamp('enrollmentCodeUsedAt', { mode: 'date' }),

  /**
   * The OUTSTANDING challenge nonce (`issueChallenge` / `verifyChallengeResponse`
   * in `env-bridge`) — one per enrollment at a time, replaced by each new
   * request. Stored here rather than in process memory so a proof signed
   * against one web replica verifies on another. Consumed by compare-and-set
   * on `challengeUsedAt`.
   */
  challengeNonce: text('challengeNonce'),
  /**
   * When the outstanding challenge was issued — stored, not fabricated from
   * the expiry (Codex C15), so the pure gate can refuse an inverted window and
   * the audit trail says when the nonce was minted. Set with the nonce.
   */
  challengeIssuedAt: timestamp('challengeIssuedAt', { mode: 'date' }),
  challengeExpiresAt: timestamp('challengeExpiresAt', { mode: 'date' }),
  challengeUsedAt: timestamp('challengeUsedAt', { mode: 'date' }),

  /** Last advertised capabilities (from `hello`). NULL until the first handshake. */
  capabilities: jsonb('capabilities').$type<DriveEnvLocalCapabilities>(),

  /**
   * The daemon PROCESS the last hello came from — a random id the daemon mints
   * once per process and attests inside its signed hello (GA wave 3, Codex P2
   * #7). A reconnect without a restart keeps it; a restart changes it, and a
   * changed epoch is what expires the mirror's `session`-scoped approvals for
   * this env (the daemon's own session rows died with the process). NULL until
   * the first hello.
   */
  daemonEpoch: text('daemonEpoch'),

  /**
   * Which web INSTANCE holds this machine's live bridge socket (M2 terminals),
   * stamped at hello from the deployment's instance id (`FLY_MACHINE_ID`) and
   * cleared — compare-and-set on the same id — when that socket closes. A
   * request that has to reach the machine (a terminal's stream, an approval
   * re-issue) and lands on another replica is replayed to this one. NULL when
   * no instance holds it, or on a deployment with a single, unnamed instance.
   * A routing hint only: every request is re-authorized on the instance that
   * serves it, and a stale value costs one failed replay, never access.
   */
  holderInstanceId: text('holderInstanceId'),

  /**
   * The owner's passkeys, pinned at enrolment for the passkey check on chat
   * approvals that was REMOVED on 2026-12-04 (ADR 0010). UNUSED: nothing reads
   * it and nothing writes it. Left in place so existing rows keep their stored
   * values and no migration touches them; a later cleanup may drop it.
   */
  ownerCredentials: jsonb('ownerCredentials').$type<DriveEnvLocalOwnerCredentials>(),

  /**
   * The computer's ACCESS LEVEL (LEN-7): one of Files only, Ask me or Full
   * access — the single knob that says what an agent may do on this computer.
   * PageSpace derives its own signing allow-set (`serverPolicy`) from it,
   * sends it to the machine as a signed update, and the machine applies the
   * lower of it and its own policy file. Written only by the env OWNER.
   *
   * NULL means the computer was paired before access levels existed and its
   * owner has not chosen one yet: nothing is widened silently. A computer
   * created after this change always carries a level, Ask me by default.
   */
  accessLevel: text('accessLevel'),

  /**
   * The level the MACHINE reported it effectively applies, from its signed
   * acknowledgement of the last level update (LEN-8). It can only be lower
   * than `accessLevel` — a policy file on the computer lowers it — so the
   * owner can see "Full access, limited to Ask me on this computer" instead of
   * wondering why they are still being asked. NULL until the first ack.
   */
  effectiveAccessLevel: text('effectiveAccessLevel'),

  /**
   * Per-agent exceptions on this computer (LEN-13): No access, or Ask me on a
   * Full access computer, for the global assistant or one custom agent page.
   * Empty by default — every agent the owner has gets the computer's level.
   * An exception can only lower what the computer allows. Written only by the
   * env OWNER, through the validated owner-only route.
   */
  agentExceptions: jsonb('agentExceptions').$type<DriveEnvAgentException[]>().notNull().default([]),

  /** The drive's allow-set for this env. Deny-by-default. */
  serverPolicy: jsonb('serverPolicy')
    .$type<DriveEnvLocalServerPolicy>()
    .notNull()
    .default({ ops: [], checkpoint: false }),

  /** Who may bind a session to this env. See the table docblock. */
  bindPolicy: text('bindPolicy').notNull().default('owner'),

  /** Last heartbeat / handshake. Drives the derived connection status. NULL = never connected. */
  lastSeenAt: timestamp('lastSeenAt', { mode: 'date' }),
  /** When enrollment completed (public key pinned). NULL = code issued, not yet enrolled. */
  enrolledAt: timestamp('enrolledAt', { mode: 'date' }),
  /** When the machine's enrollment was revoked. NULL = live. A revoked env refuses every bind and token mint. */
  revokedAt: timestamp('revokedAt', { mode: 'date' }),
  /**
   * STOP (GA wave 3). When the OWNER paused this environment's grants; NULL =
   * running. While set, `decideSign` refuses every grant with the typed reason
   * `paused` — the key stays pinned, the policy stays, the socket stays, the
   * row stays: Resume clears it and nothing has to be re-enrolled. Written
   * only through the owner-only compare-and-set (`setPaused`, [D-6]); drive
   * admins keep Delete and Revoke and never get Stop. Distinct from
   * `revokedAt`, which is terminal.
   */
  pausedAt: timestamp('pausedAt', { mode: 'date' }),
  /**
   * The Stop the MACHINE still owes an acknowledgement for: the `pausedAt`
   * stamp of the last Stop, kept until the machine signs `pause_result` for
   * it. Separate from `pausedAt` because Resume clears that one — and a Stop
   * whose frame had not yet reached the socket's replica must still be
   * delivered (and its processes killed) even after a quick Resume (Codex P1
   * on #2590). NULL = nothing owed.
   */
  pauseOwedAt: timestamp('pauseOwedAt', { mode: 'date' }),

  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updatedAt', { mode: 'date' }).notNull().$onUpdate(() => new Date()),
}, (table) => ({
  /**
   * The composite FK — see the table docblock. Cascades with the env; NO
   * ACTION on update, which is exactly what refuses flipping a local parent
   * to `'sprite'` while this row exists.
   */
  envFk: foreignKey({
    columns: [table.envId, table.substrate],
    foreignColumns: [driveEnvs.id, driveEnvs.substrate],
  }).onDelete('cascade'),

  /** This row is local by definition; the column exists for the FK. */
  substrateCheck: check('drive_env_local_substrate_check', sql`${table.substrate} = 'local'`),

  /** Art 15 export and the sidebar both select a user's machines by owner. */
  ownerIdIdx: index('drive_env_local_owner_id_idx').on(table.ownerId),

  /** The wire identity must name exactly one env. */
  enrollmentIdUnique: unique('drive_env_local_enrollment_id_unique').on(table.enrollmentId),

  /** An ENROLLED row carries its key — all three identity columns — or it is not enrolled. */
  enrolledHasKeyCheck: check(
    'drive_env_local_enrolled_has_key_check',
    sql`${table.enrolledAt} IS NULL OR (${table.machinePublicKey} IS NOT NULL AND ${table.machineKeyFingerprint} IS NOT NULL AND ${table.serverKeyId} IS NOT NULL)`,
  ),

  /** The closed bind-policy set, enforced at the row and built from `DRIVE_ENV_BIND_POLICIES` so the two cannot drift. */
  bindPolicyCheck: check('drive_env_local_bind_policy_check', sql`${table.bindPolicy} IN (${sqlStringList(DRIVE_ENV_BIND_POLICIES)})`),

  /**
   * LEN-7: a stored level is one of the closed set, or NULL for a computer
   * paired before levels existed. The NULL arm is what lets an existing
   * Desktop pairing keep its old limit until its owner chooses a level.
   */
  accessLevelCheck: check('drive_env_local_access_level_check', sql`${table.accessLevel} IS NULL OR ${table.accessLevel} IN (${sqlStringList(DRIVE_ENV_ACCESS_LEVELS)})`),
  effectiveAccessLevelCheck: check('drive_env_local_effective_access_level_check', sql`${table.effectiveAccessLevel} IS NULL OR ${table.effectiveAccessLevel} IN (${sqlStringList(DRIVE_ENV_ACCESS_LEVELS)})`),

  /** LEN-13: exceptions are a jsonb ARRAY; the owner-only route validates every entry before the write. */
  agentExceptionsCheck: check('drive_env_local_agent_exceptions_check', sql`jsonb_typeof(${table.agentExceptions}) = 'array'`),
}));

export const driveEnvLocalRelations = relations(driveEnvLocal, ({ one }) => ({
  env: one(driveEnvs, {
    fields: [driveEnvLocal.envId],
    references: [driveEnvs.id],
  }),
  owner: one(users, {
    fields: [driveEnvLocal.ownerId],
    references: [users.id],
  }),
}));

export type DriveEnvLocal = typeof driveEnvLocal.$inferSelect;
export type NewDriveEnvLocal = typeof driveEnvLocal.$inferInsert;
