import { pgTable, text, timestamp, boolean, bigint, index, uniqueIndex, unique, check } from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { users } from './auth';
import { drives } from './core';

/**
 * Drive Environments — deliberate, PERSISTENT per-drive machines.
 *
 * A session (`agent_workspaces`) is an EPHEMERAL working context: it owns a
 * Sprite keyed to its own id, and closing it takes the filesystem with it.
 * That is the right default and it stays the default. What it cannot express
 * is an environment you *return to* — so an env is the second thing: a named,
 * drive-owned machine that outlives every session run inside it.
 *
 * **An env is a DRIVE entity, not a page.** It is deliberately NOT a revival
 * of the deleted MACHINE page type: an env has no tree position, no
 * permissions of its own, and no content. `createdBy` is AUDIT ONLY — it
 * records who asked for the env and nothing else. The env belongs to the
 * drive, which is also who pays for it (attribution resolves to the drive
 * owner, never to the creator), so a creator leaving the drive must not
 * strand or re-bill a machine the drive still uses. Hence `set null` on that
 * FK and `cascade` on `driveId`.
 *
 * **A Sprite belongs to exactly ONE row.** This is the invariant the whole
 * env/session split rests on. An env-bound session carries `envId` and NO
 * Sprite columns (CHECK-enforced on `agent_workspaces`, the same shape
 * `agent_workspace_shells` already uses by having no Sprite columns at all),
 * so "ending an env session must not kill the env" is STRUCTURAL rather than
 * a flag someone has to remember to read: the end planner sees `sandboxId IS
 * NULL` and stamps `endedAt`, killing nothing. There is no owner-of-sprite
 * boolean and no special-cased teardown CAS, because there is nothing to
 * disambiguate.
 *
 * **There is NO KIND COLUMN, and that is a decision rather than an omission.**
 * An earlier cut of this table carried a `drive_env_kind` enum
 * (`dev|staging|deploy`) plus a CHECK partitioning Sprite pointers by it.
 * Both are gone. dev / staging / prod are USE CASES a user expresses by
 * NAMING an env, not types the schema needs to know — an enum would have
 * forced every new use case through a migration and an `ALTER TYPE`, to buy
 * nothing the name does not already say.
 *
 * **`substrate` is a different axis, and it was reserved.** A use case can be
 * expressed by a name; WHAT RUNS THE ENV cannot. The founder's 2026-08-18
 * ratification anticipated exactly this ("onprem later via a local bridge to
 * the user's own shell"; "envs will need a size/class attribute eventually —
 * billing language must never change when substrate does"), so `substrate`
 * is that attribute: `'sprite'` (the default, every pre-existing row) or
 * `'local'` — the user's own machine, reached through the zero-trust bridge
 * (`packages/lib/src/env-bridge/`), with its connection facts in the 1:1
 * sibling `drive_env_local`. It is NOT a revival of the use-case kind: it
 * changes the provisioner branch, never the product vocabulary.
 *
 * The corollary still holds, and the CHECK below is what keeps it true:
 * **every env that carries a Sprite pointer is a Sprite env.** A local env is
 * CHECK-forbidden (`drive_envs_local_no_sprite_check`) from holding
 * `spriteKey`, `sandboxId` or `spriteInstanceId`, so it is STRUCTURALLY
 * outside every predicate that keys off `sandboxId IS NOT NULL` — the reclaim
 * trigger, `machine_sprite_reclaims`, `sandbox-storage-billing`'s row source,
 * the live-sprite index, orphan reconcile — with no `WHEN substrate = ...`
 * guard anywhere. When the Fly serving tier arrives it still attaches as a
 * `published_apps.envId` hosting row pointing AT an env; it never puts Fly
 * pointers on this row.
 *
 * **No stored status.** Derived the way `workspace-status.ts` derives a
 * session's, from the pointer columns below. Status is a reading of the
 * pointers, and a cached reading of a pointer is a lie waiting for a crash.
 *
 * **Names address here, deliberately.** `(driveId, name)` is UNIQUE — a
 * documented exception to the repo's "ids address, names label" rule (see
 * `agent_workspaces.name`, which carries no uniqueness at all). An env is a
 * deliberate target that humans and pipelines name out loud ("promote to
 * staging"), so two envs called `staging` in one drive is an ambiguity the
 * product cannot resolve. With the kind enum gone the name is also the ONLY
 * thing distinguishing one env's role from another's, which makes its
 * uniqueness load-bearing rather than merely tidy. Ids remain the wire
 * address everywhere else.
 */
/** The closed substrate set. `DRIVE_ENV_SUBSTRATES[0]` is the column default. */
export const DRIVE_ENV_SUBSTRATES = ['sprite', 'local'] as const;
export type DriveEnvSubstrate = (typeof DRIVE_ENV_SUBSTRATES)[number];

/**
 * `'a', 'b'` as raw SQL, for a CHECK's `IN (...)` over a closed set the code
 * also exports. Raw on purpose: a CHECK is DDL, so the values must be inlined
 * literals (bound parameters cannot appear in a constraint), and the emitted
 * text has to match what drizzle-kit already snapshotted.
 */
export const sqlStringList = (values: readonly string[]) => sql.raw(values.map((value) => `'${value}'`).join(', '));

export const driveEnvs = pgTable('drive_envs', {
  /**
   * The env's own identity — the API address, and the fold input for the
   * Sprite key it is provisioned under (`deriveDriveEnvSpriteKey`, namespace
   * `drive-env-sprite:v1`, name prefix `pgs-env-`; that helper lands with the
   * Phase 0 lifecycle work and is not in this PR). Client-generated cuid2,
   * same as every other row here.
   */
  id: text('id').primaryKey().$defaultFn(() => createId()),

  /**
   * The owning drive. NOT NULL and cascading — unlike a session, an env has no
   * user-scoped form: there is no "global assistant env", because an env
   * exists to be shared by a drive's members. Deleting the drive takes its
   * envs with it, and the reclaim trigger rescues each Sprite pointer on the
   * way out.
   */
  driveId: text('driveId')
    .notNull()
    .references(() => drives.id, { onDelete: 'cascade' }),

  /**
   * Unique within the drive — the deliberate naming exception, and now the
   * only expression of an env's ROLE (`dev`, `staging`, `prod`, or anything
   * else a team finds useful). See the table docblock.
   */
  name: text('name').notNull(),

  /**
   * What runs this env: `'sprite'` (default — every pre-existing row) or
   * `'local'` (the user's own machine via the bridge; connection facts live in
   * `drive_env_local`). The default is what lets the CHECKs below ship VALID
   * on a populated table without a backfill. See the table docblock for why
   * this is the reserved substrate axis and not the deleted use-case kind.
   */
  substrate: text('substrate').notNull().default('sprite'),

  /**
   * May the GLOBAL ASSISTANT reach this environment? Default FALSE, and the
   * absence of a value is never a grant.
   *
   * **Why the flag lives HERE, on `drive_envs`, and not on the local sibling.**
   * The question "may the one agent whose context spans every drive act in
   * this environment?" is asked of an ENVIRONMENT, not of a substrate. A
   * cloud Sprite env and a user's own machine must answer it the same way,
   * through one column and one read, or the answer drifts the moment a
   * second substrate arrives. `drive_env_local` holds only facts that ONLY a
   * bridged machine has (a pinned key, a heartbeat, a bind policy); visibility
   * is not one of them.
   *
   * **What it is, and what it is NOT.** It decides only what the global
   * assistant can SEE and therefore address. It grants nothing: for a local
   * env, who may actually drive the machine is still `bindPolicy = 'owner'`
   * decided by `drive_env_local.ownerId` ([D-6], invariant 13), and turning
   * visibility on does not widen that by one user. Turning it OFF is checked
   * on every call, not only at bind, so revoking it refuses the next call
   * rather than honouring an earlier reach.
   *
   * **Who may change it** is the environment's OWNER — `drive_env_local.ownerId`
   * for a local env — never a drive role. A Sprite env has no such owner, so
   * no surface can set this column true for one today; it is therefore
   * fail-closed for that substrate by construction rather than by omission,
   * and the day cloud envs grow an owner they answer through this same column.
   */
  visibleToGlobalAssistant: boolean('visibleToGlobalAssistant').notNull().default(false),

  /**
   * AUDIT ONLY: who created the env. `set null` because the env is
   * DRIVE-owned — the creator leaving must neither delete a machine the drive
   * still uses nor leave a dangling id behind. Nothing resolves payment,
   * permission or lifecycle through this column; all three go through
   * `driveId`.
   */
  createdBy: text('createdBy').references(() => users.id, { onDelete: 'set null' }),

  /**
   * D-OW-28: who this env's compute — its storage, and its published app's wakes, awake time and
   * storage — is RECORDED under and CAPPED against on an org drive: the member who created it.
   * NULL means the drive's lead, who is accountable for the drive: an env created before this
   * column existed, or one whose creator left the org (`leaveOrganization` clears it). Payment
   * still goes through `driveId` (the org pool for an org drive); this only names whose
   * per-member cap the cost counts toward. Distinct from `createdBy`, which stays an audit record.
   */
  costOwnerId: text('costOwnerId').references(() => users.id, { onDelete: 'set null' }),

  /**
   * The owner's default env, "Home": the one every auto-created session (the
   * Global Assistant's, Imago's) runs in, so a user gets ONE machine to return
   * to instead of a fresh Sprite per conversation. Only ever true in a HOME
   * drive, at most once per drive (partial unique index below), and set only by
   * `ensureHomeDriveEnv` — never by a user-facing create. It does not count
   * toward the payer's env ceiling: the ceiling meters envs made on purpose.
   */
  isHome: boolean('isHome').notNull().default(false),

  // ---------------------------------------------------------------------------
  // Sprite identity, mirroring `agent_workspaces` column for column. All
  // NULLABLE for the same reason: the row exists from the moment the env is
  // created, which is BEFORE any Sprite (envs provision lazily, on the first
  // session that runs inside one), and a torn-down env clears back toward this
  // state while KEEPING its row — an env survives its machine, which is the
  // entire point of an env.
  //
  // Unconditional: every env is Sprite-backed. Nothing here is gated on a
  // kind, because there is no kind.
  // ---------------------------------------------------------------------------

  /** Opaque HMAC name this env's Sprite is provisioned under — distinct per env, stable across a replacement (what an identity CAS needs). NULL until first provisioned. */
  spriteKey: text('spriteKey'),

  /** The Sprite's NAME (reused across re-creates) — see `spriteInstanceId` for the actual identity. NULL until first provisioned. */
  sandboxId: text('sandboxId'),

  /**
   * The platform's id for the Sprite INSTANCE this row points at. `sandboxId`
   * cannot tell a replacement VM from the one we meant to act on (same name),
   * so every teardown CAS — and the reclaim outbox's ABA guard — keys on this.
   * NULL when the platform reported none.
   */
  spriteInstanceId: text('spriteInstanceId'),

  /** Proof of the egress lockdown confirmed for THIS env's VM, handed back on the next provision. NULL when unproven. */
  egressPolicyToken: text('egressPolicyToken'),

  /** Durable teardown INTENT — recorded BEFORE the kill so a crash mid-teardown is still reclaimable. NULL = nobody has asked for this Sprite to die. */
  teardownRequestedAt: timestamp('teardownRequestedAt', { mode: 'date' }),

  /** When this row's `sandboxId` Sprite was CONFIRMED destroyed. NULL = we believe a live Sprite exists under `sandboxId`. */
  spriteTornDownAt: timestamp('spriteTornDownAt', { mode: 'date' }),

  // ---------------------------------------------------------------------------
  // Storage attribution — identical in shape to `agent_workspaces` so the one
  // DI'd reconcile (`sandbox-storage-reconcile.ts`) can read both row sources.
  // An env IS the billed persistence unit; attribution resolves to the drive
  // owner with no fallback (a drive mid-delete simply skips the cycle).
  // ---------------------------------------------------------------------------

  /** Watermark for the storage reconcile — bill only the elapsed window, then advance, so overlapping runs never double-bill. Defaults to now() so a row never bills retroactively. */
  storageLastBilledAt: timestamp('storageLastBilledAt', { mode: 'date' }).defaultNow().notNull(),
  /** Measured used BYTES on this env's filesystem, captured while it is already awake — never by waking a hibernating Sprite. NULL = never measured. */
  storageMeasuredBytes: bigint('storageMeasuredBytes', { mode: 'number' }),
  /** When `storageMeasuredBytes` was captured — drives the measurement throttle and the reconcile's staleness signal. NULL alongside NULL bytes = never measured. */
  storageMeasuredAt: timestamp('storageMeasuredAt', { mode: 'date' }),

  /** Last time a session in this env did anything the sandbox cared about. NULL = nothing since creation. Reported, never acted on — an env is persistent, so idleness must not destroy it. */
  lastActiveAt: timestamp('lastActiveAt', { mode: 'date' }),

  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updatedAt', { mode: 'date' }).notNull().$onUpdate(() => new Date()),
}, (table) => ({
  driveIdIdx: index('drive_envs_drive_id_idx').on(table.driveId),
  /** D-OW-28: a departing member's envs are found by this column and handed to the drive lead. */
  costOwnerIdx: index('drive_envs_cost_owner_idx').on(table.costOwnerId),

  /** The naming exception, enforced. See the table docblock for why an env is addressed by name. */
  driveNameUnique: uniqueIndex('drive_envs_drive_name_idx').on(table.driveId, table.name),

  /** At most one Home env per drive — the backstop for two first uses racing `ensureHomeEnv`. */
  homePerDriveUnique: uniqueIndex('drive_envs_home_per_drive_idx').on(table.driveId).where(sql`${table.isHome}`),

  /**
   * The same "still believed live" slice the session table indexes, scanned by
   * the same crons. `sandbox-storage-billing.ts` reads it today — its
   * `listDriveEnvSprites` row source is this predicate, literally;
   * `workspace-orphan-reconcile-runtime.ts` joins when envs are folded into it
   * too. Partial, because never-provisioned envs are permanently
   * outside the predicate and would otherwise be scanned forever.
   */
  liveSpriteIdx: index('drive_envs_live_sprite_idx')
    .on(table.sandboxId, table.spriteTornDownAt)
    .where(sql`${table.sandboxId} IS NOT NULL AND ${table.spriteTornDownAt} IS NULL`),

  /** The closed substrate set, enforced at the row and built from `DRIVE_ENV_SUBSTRATES` so the two cannot drift. */
  substrateCheck: check('drive_envs_substrate_check', sql`${table.substrate} IN (${sqlStringList(DRIVE_ENV_SUBSTRATES)})`),

  /**
   * Redundant with the PK on purpose: it is the TARGET of `drive_env_local`'s
   * composite FK `(envId, substrate) → (id, substrate)`. That FK is what makes
   * the sibling relationship a database fact in BOTH write directions — a
   * sibling cannot attach to a Sprite env, and a local env cannot be flipped
   * to `'sprite'` while its sibling exists — with no trigger to forget.
   */
  idSubstrateUnique: unique('drive_envs_id_substrate_unique').on(table.id, table.substrate),

  /**
   * A local env may hold NO Sprite pointer. This is what makes a local row
   * structurally invisible to every `sandboxId IS NOT NULL` predicate — the
   * same shape `agent_workspaces_env_no_sprite_check` gives env-bound
   * sessions. Ships VALID: the `'sprite'` default makes it vacuously true of
   * every row that existed before the column did.
   */
  localNoSpriteCheck: check(
    'drive_envs_local_no_sprite_check',
    sql`${table.substrate} = 'sprite' OR (${table.spriteKey} IS NULL AND ${table.sandboxId} IS NULL AND ${table.spriteInstanceId} IS NULL)`,
  ),
}));

export const driveEnvsRelations = relations(driveEnvs, ({ one }) => ({
  drive: one(drives, {
    fields: [driveEnvs.driveId],
    references: [drives.id],
  }),
  // `createdBy` only. There is deliberately NO `sessions: many(agentWorkspaces)`
  // here: declaring it would make this module import `agent-workspaces.ts`,
  // which already imports this one for its `envId` FK. The session side owns
  // that edge (`agentWorkspacesRelations.env`), which is also where the FK
  // lives — one direction, no cycle.
  creator: one(users, {
    fields: [driveEnvs.createdBy],
    references: [users.id],
  }),
}));

export type DriveEnv = typeof driveEnvs.$inferSelect;
export type NewDriveEnv = typeof driveEnvs.$inferInsert;
