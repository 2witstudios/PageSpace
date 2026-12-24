import { pgTable, text, timestamp, boolean, bigint, index, uniqueIndex, check } from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { users } from './auth';
import { drives } from './core';
import { driveEnvs } from './drive-envs';

/**
 * Agent Sessions
 *
 * A session is a WORKING CONTEXT: a drive-level workspace that owns one sandbox
 * and hosts many conversations (with any of the drive's agents, or the global
 * assistant) plus any number of shells. It is the successor to the old Machine
 * in exactly one respect — the environment is primary, and what runs inside it
 * (chats, PTYs) lives inside it — while keeping everything the machine model
 * got wrong out: no git topology, no project/branch tiers, lazy provisioning.
 *
 * **A session is NOT a conversation.** The first cut of this table conflated
 * them: `conversationId` was the PRIMARY KEY and the Sprite name was folded
 * from it, which forced one environment per chat thread and made it
 * structurally impossible for two conversations to share a working context
 * (it is why panes could not share a sandbox). A session and a conversation
 * have different lifecycles and a genuine one-to-many relationship: a thread's
 * membership is a node in `agent_workspace_nodes` whose `rootId` is this row,
 * so a thread's history and its filesystem always agree. Moving a thread
 * elsewhere is a FORK (a new node in another tree), never a rebind (a
 * retroactive mutation).
 *
 * That membership USED to be `conversations.workspaceId`, a FK pointing here,
 * with pane rows saying separately where the thread appeared on screen. Two
 * structures for one fact; the column and the pane tables were dropped at
 * migration 0256 and the node tree is now the only record of either.
 *
 * **A session is born non-empty, and stays open until it is ended.** It is born
 * with its first conversation (spawning a session spawns an agent). It is NOT
 * ended by its last pane going away: closing the last pane leaves the session
 * open holding an empty tree, and ending is its own act aimed at the session
 * (`endedAt`), so closing something can never end more than was asked. An
 * earlier cut of this docblock claimed the reverse, and the reclaim machinery
 * must not assume a live session holds at least one node.
 *
 * **Ids address, names label.** `name` is a display label with NO uniqueness
 * constraint of any kind — nothing ever looks a session up by it, so renaming
 * can never break a connection and two identically-named sessions are never
 * ambiguous. (Shell names do carry a uniqueness constraint, for unambiguous
 * tab titles only — see `agent_workspace_shells`.)
 *
 * Every session has a drive. A global-assistant session lives in its owner's
 * Home drive, which cannot be shared, so access and billing stay with the owner.
 * There is deliberately NO `agentPageId` here: a session hosts conversations
 * with MANY agents, so the agent association lives on each conversation
 * (`conversations.contextId`), never on the session.
 *
 * A killed session KEEPS its row: `end` stamps `teardownRequestedAt` /
 * `spriteTornDownAt` / `endedAt` and deletes nothing, so its conversations
 * remain reachable as history. Idleness never destroys anything (Sprites
 * hibernate on their own; an idle VM costs bytes-written storage, not
 * compute), so a row idle for years still resumes.
 */
export const agentWorkspaces = pgTable('agent_workspaces', {
  /**
   * The session's own identity — the tool address, the `?session=` URL value,
   * and the Sprite-key fold. Deliberately NOT a conversation id: the sandenv's
   * name derives from this, so every conversation and shell in the session
   * resolves the same sandbox BY CONSTRUCTION.
   */
  id: text('id').primaryKey().$defaultFn(() => createId()),

  /**
   * The drive this workspace belongs to. A global-assistant session lives in
   * its owner's Home drive. The column is still nullable, but no row may be:
   * `agent_workspaces_drive_id_not_null_check` below refuses a null, and
   * `NOT NULL` follows once production is confirmed clean (IMX-5.1). Cascades:
   * deleting a drive takes its sessions with it, and the reclaim trigger
   * rescues each Sprite pointer on the way out.
   */
  driveId: text('driveId').references(() => drives.id, { onDelete: 'cascade' }),

  ownerId: text('ownerId')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),

  /** Display label only (auto-named at spawn). Deliberately NOT unique and never an address. */
  name: text('name'),

  /**
   * The persistent ENVIRONMENT this session runs inside, or NULL for the
   * default ephemeral session that owns its own Sprite. An env-bound session
   * has no Sprite of its own — it borrows the env's, sharing that filesystem
   * with every other session in the same env (see `drive_envs`).
   *
   * **`on delete cascade`: an env OWNS its sessions.** Deleting an env deletes
   * the sessions that ran inside it, and with them their panes
   * (`agent_workspace_nodes`), that tree's rev counter
   * (`agent_workspace_node_revs`) and their shells
   * (`agent_workspace_shells`) — everything that already cascades from a
   * session row.
   *
   * **Chat history is NOT among it, because nothing links the two.**
   * `conversations` carries no column pointing at a session: `workspaceId` was
   * dropped at migration 0256, and a pane's `targetId` is polymorphic with NO
   * foreign key by design, so a node's death cannot reach a conversation.
   * Conversations are independent rows keyed to their user and stay reachable
   * through the cross-session past-conversations surface. What a cascade
   * destroys is LAYOUT — where things sat on screen — plus the shells' cold
   * scrollback, not the threads themselves.
   *
   * Nor is any accounting lost: an env-bound session is CHECK-forbidden from
   * holding Sprite pointers or storage/billing columns (see
   * `agent_workspaces_env_no_sprite_check`), so the row cascading away carries
   * no VM to orphan, no bytes to bill, and no audit trail. The env's own row
   * carries all of that, and its teardown is what the reclaim trigger guards.
   *
   * This is deliberately NOT `set null`, which an earlier cut of this column
   * used on the reasoning that a session must outlive its env "so its
   * conversations stay readable". That reasoning was simply false — the
   * conversations were never at risk, because they were never attached — and
   * it bought a real defect for nothing: a nulled binding leaves a row
   * IDENTICAL to a never-provisioned ephemeral session (`envId` NULL,
   * `sandboxId` NULL, `driveId` set), so reopening it would silently
   * provision a fresh, empty Sprite instead of the shared filesystem the user
   * expects to return to. Cascade removes that state rather than documenting
   * it.
   */
  envId: text('envId').references(() => driveEnvs.id, { onDelete: 'cascade' }),

  // The session's pane tree lives in `agent_workspace_nodes` behind
  // `agent_workspace_node_revs` — see `agent-workspace-nodes.ts`. It was a
  // `workspaceState` jsonb blob here, then four `agent_workspace_pane_*` /
  // `_layout_*` tables; all of it is gone, because a client-authored blob with
  // three writers, and then a grid reconciled with a membership column by
  // convention, are the same drift bug class stated twice.

  // ---------------------------------------------------------------------------
  // Per-session Sprite identity. All NULLABLE: a row exists from the moment a
  // session is spawned, which is BEFORE (and possibly forever without) a
  // Sprite, and a torn-down session clears back toward this state while
  // keeping its row.
  // ---------------------------------------------------------------------------

  /**
   * The opaque HMAC name this session's Sprite is provisioned under
   * (`deriveAgentSessionSpriteKey`, folded on `id`) — distinct per session, so
   * two sessions can never resolve to the same VM, and stable across a
   * replacement, which is what an identity CAS needs. NULL until first
   * provisioned.
   */
  spriteKey: text('spriteKey'),

  /** The Sprite's NAME (reused across re-creates) — see `spriteInstanceId` for the actual identity. NULL until first provisioned. */
  sandboxId: text('sandboxId'),

  /**
   * The platform's id for the Sprite INSTANCE this row points at — the VM's
   * actual identity. Comparing `sandboxId` cannot distinguish a replacement
   * Sprite from the one we meant to act on (same name), so every teardown CAS
   * keys on this. NULL when the platform reported none.
   */
  spriteInstanceId: text('spriteInstanceId'),

  /** Proof of the egress lockdown confirmed for THIS session's VM, handed back on the next provision. NULL when unproven. */
  egressPolicyToken: text('egressPolicyToken'),

  /**
   * Durable teardown INTENT — recorded BEFORE the kill so a crash mid-teardown
   * is still reclaimable. NULL = nobody has asked for this Sprite to die. The
   * orphan reconciler requires it before it destroys anything.
   */
  teardownRequestedAt: timestamp('teardownRequestedAt', { mode: 'date' }),

  /**
   * When this row's `sandboxId` Sprite was CONFIRMED destroyed. NULL = we
   * believe a live Sprite exists under `sandboxId`. The row OUTLIVES the
   * Sprite on purpose: a stamped row resolves as having no live Sprite, and
   * its conversations remain readable history.
   */
  spriteTornDownAt: timestamp('spriteTornDownAt', { mode: 'date' }),

  // ---------------------------------------------------------------------------
  // Storage attribution. A session's Sprite has its own persistent filesystem,
  // so it accrues storage cost independently; attribution resolves to the
  // drive's owner via `driveId`, falling back to `ownerId` for a
  // global-assistant session.
  // ---------------------------------------------------------------------------

  /** Watermark for the storage reconcile — bill only the elapsed window, then advance, so overlapping runs never double-bill. Defaults to now() so a row never bills retroactively. */
  storageLastBilledAt: timestamp('storageLastBilledAt', { mode: 'date' }).defaultNow().notNull(),
  /** Measured used BYTES on this session Sprite's filesystem, captured while it is already awake — never by waking a hibernating Sprite. NULL = never measured. */
  storageMeasuredBytes: bigint('storageMeasuredBytes', { mode: 'number' }),
  /** When `storageMeasuredBytes` was captured — drives the measurement throttle and the reconcile's staleness signal. NULL alongside NULL bytes = never measured. */
  storageMeasuredAt: timestamp('storageMeasuredAt', { mode: 'date' }),

  /** Last time this session did anything a sandbox cared about. NULL = nothing since creation. Reported, never acted on — idleness does not destroy. */
  lastActiveAt: timestamp('lastActiveAt', { mode: 'date' }),
  /** Stamped when the session ended (explicitly, or via its last pane closing); the row survives as history. */
  endedAt: timestamp('endedAt', { mode: 'date' }),

  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updatedAt', { mode: 'date' }).notNull().$onUpdate(() => new Date()),
}, (table) => ({
  driveIdIdx: index('agent_workspaces_drive_id_idx').on(table.driveId),
  ownerIdIdx: index('agent_workspaces_owner_id_idx').on(table.ownerId),
  // The cron scans this exact predicate (`sandbox-storage-billing.ts`,
  // `workspace-orphan-reconcile-runtime.ts`): "still believed live". A
  // partial index keeps it to the live slice rather than a seq scan over
  // every ended/never-provisioned row, which is the overwhelming majority at
  // any real scale.
  liveSpriteIdx: index('agent_workspaces_live_sprite_idx')
    .on(table.sandboxId, table.spriteTornDownAt)
    .where(sql`${table.sandboxId} IS NOT NULL AND ${table.spriteTornDownAt} IS NULL`),
  envIdIdx: index('agent_workspaces_env_id_idx').on(table.envId),

  /**
   * **A Sprite belongs to exactly one row**, stated where it can be violated.
   *
   * An env-bound session borrows its env's VM, so it must hold no pointer of
   * its own. Without this, an `envId` row that also carried a `sandboxId` would
   * make two rows claim one Sprite, and everything downstream breaks in the
   * expensive direction: the end planner would see a pointer and tear down the
   * SHARED env filesystem when one session closed, the AFTER DELETE triggers
   * on BOTH tables would enqueue the same name, and the orphan reconciler
   * would be handed a live VM that another row still believes it owns.
   *
   * The three identity columns, matching `drive_envs_sprite_kind_check` —
   * `sandboxId` addresses, `spriteKey` derives, `spriteInstanceId` guards.
   *
   * Ships NOT VALID (see the migration): `agent_workspaces` is POPULATED, so
   * per the repo's two-stage rule (precedent 0249/0250 → 0251) release N adds
   * the constraint — fully enforced for every new and updated row from the
   * moment it lands — and release N+1 runs `VALIDATE CONSTRAINT` against the
   * legacy corpus. Both stages cannot ship together: every pending migration
   * runs in ONE invocation, so a same-release VALIDATE is not a second stage
   * at all. Every existing row satisfies it vacuously (`envId` did not exist
   * until this migration, so it is NULL everywhere), which is exactly why the
   * validation is cheap and uncontroversial — it is staged for the rule, not
   * because the corpus is in doubt.
   */
  envNoSpriteCheck: check(
    'agent_workspaces_env_no_sprite_check',
    sql`${table.envId} IS NULL OR (${table.sandboxId} IS NULL AND ${table.spriteKey} IS NULL AND ${table.spriteInstanceId} IS NULL)`,
  ),

  /**
   * **`agent_workspaces_env_needs_drive_check` WAS HERE AND IS DELIBERATELY
   * GONE** (phase "a global assistant reaches any environment it may see",
   * leaf D; migration 0393). It read `envId IS NULL OR driveId IS NOT NULL`.
   *
   * It was right about the case it was written for and wrong about the one the
   * founder actually asked for. Its argument was that `decideAgentSessionAccess`
   * derives access from `driveId` alone, so a row with an env and no drive
   * would route work into a drive's shared filesystem through an authorization
   * path that never looked at that drive. That argument holds for a SPRITE env
   * — which is drive-owned, drive-paid and drive-shared, and whose only access
   * answer is a drive one — and it is still enforced, in `spawnAgentSession`,
   * which refuses a Sprite env whose drive is not the session's.
   *
   * It does NOT hold for a LOCAL env, and that is the whole of the change. A
   * local env is one person's own computer: [D-6] made binding structurally
   * owner-only (`decideBind`'s `bind_policy`, `drive_env_local.ownerId`, no
   * actor role anywhere in the input), so the ownership check already exists,
   * is load-bearing, and is proven by the M1 exit gate. A global-assistant
   * session bound to a local env is private to its owner, which is the SAME
   * person the bind gate already restricted it to. (Such a session had no drive
   * when this was dropped; it lives in Home now, and `driveIdNotNullCheck` below
   * refuses a null for every session, env-bound or not.) Relaxing this removed a
   * redundant scoping check rather than introducing a new ownership one
   * ([D-4]).
   *
   * **Where the guarantee lives now**, since it is no longer a CHECK: in
   * `spawnAgentSession`, as two branches that cannot both be forgotten — a
   * local env goes through `gateLocalEnvBind` (owner-only), and any other
   * substrate must still satisfy `env.driveId === driveId`. The service's test
   * matrix pins both, including the negative that a non-owner is still refused
   * a local env and that a Sprite env is still refused a driveless session.
   */

  /**
   * Every session has a drive (ADR 0007 §6, ADR 0013 §5; IMX-5.0). Ships NOT
   * VALID, in the migration that first moves existing null rows into their
   * owner's Home drive: every INSERT and UPDATE is checked from then on.
   * IMX-5.1 validates it and makes the column NOT NULL, in a later release,
   * once production reports zero nulls
   * (`docs/2.0-architecture/agent-sessions.md`, "Every session has a drive").
   */
  driveIdNotNullCheck: check('agent_workspaces_drive_id_not_null_check', sql`${table.driveId} IS NOT NULL`),
}));

/**
 * Agent Session Shells
 *
 * A named PTY inside its session's sandbox. Every shell in a session shares
 * that ONE Sprite — hence this table carries NO Sprite columns and NO storage
 * columns: it has no VM to point at, no filesystem to measure, and therefore
 * nothing for a reclaim trigger to rescue (there is deliberately no trigger on
 * it). Killing a shell frees a process; the session's filesystem is untouched.
 *
 * `id` IS the wire address — everything after the spawn addresses a shell by
 * `shellId` and nothing else. `workspaceId` FKs the owning session, cascading so
 * ending a session takes its shells with it.
 *
 * `name` is a tab label. The `(workspaceId, name)` unique index exists ONLY so
 * two tabs in one session can't wear the same title — never for lookups, which
 * always go through `id`.
 *
 * `agentType` selects a PTY launch spec and is PTY-only by construction
 * (`'shell'` today; future PTY agent CLIs are added as entries). That is a
 * fact about THIS table — a chat surface is a conversation, which lives in
 * `conversations`, not here.
 *
 * `command` is an OPTIONAL per-shell program override — run an arbitrary
 * command in the PTY instead of the agent type's default binary.
 * `spriteExecId` is the Sprite exec session id this shell's PTY was
 * created/reattached under, set LAZILY by the realtime PTY bridge on first
 * connect, so a row can exist with `spriteExecId: null` before anyone has
 * connected to it.
 *
 * `coldTail`/`coldTailAt`/`coldTailHasOutput` are the tail of the LAST DEAD
 * incarnation's scrollback — overwritten IN PLACE on every teardown, never
 * appended to, and null until the first one. `coldTailHasOutput` is carried
 * separately from `coldTail` being non-empty because a burst larger than the
 * ring leaves an EMPTY tail on a shell that was screaming output, and empty
 * must never be misread as silence.
 */
export const agentWorkspaceShells = pgTable('agent_workspace_shells', {
  /** ≡ `shellId`, the wire address. The ONLY way anything addresses a shell. */
  id: text('id').primaryKey().$defaultFn(() => createId()),

  /** The owning session (`agent_workspaces.id`). */
  workspaceId: text('workspaceId')
    .notNull()
    .references(() => agentWorkspaces.id, { onDelete: 'cascade' }),

  ownerId: text('ownerId')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),

  /** Tab label. Unique within a session for tab clarity — still not an address. */
  name: text('name').notNull(),
  /** PTY launch spec selector — `'shell'` today; PTY-only by construction. */
  agentType: text('agentType').notNull(),
  /** Optional per-shell program override; NULL runs the agent type's default binary. */
  command: text('command'),
  /** The Sprite exec session id this PTY was created/reattached under. NULL until the bridge's first connect. */
  spriteExecId: text('spriteExecId'),

  coldTail: text('coldTail'),
  coldTailAt: timestamp('coldTailAt', { mode: 'date' }),
  coldTailHasOutput: boolean('coldTailHasOutput').notNull().default(false),

  /**
   * Who opened the terminal this row last held, on a connected computer:
   * `none` (no terminal has opened yet), `owner`, `assistant`, or
   * `assistant_approved` (an assistant's, opened with the owner's approval).
   * NULL is a row older than the column and reads as `owner`. Written with the
   * cold tail, so a stored tail always names who opened the terminal it came from.
   * Never written for a cloud terminal.
   */
  openedBy: text('openedBy'),

  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updatedAt', { mode: 'date' }).notNull().$onUpdate(() => new Date()),
}, (table) => ({
  workspaceIdIdx: index('agent_workspace_shells_workspace_id_idx').on(table.workspaceId),
  workspaceNameUnique: uniqueIndex('agent_workspace_shells_workspace_name_idx').on(table.workspaceId, table.name),
}));

export const agentWorkspacesRelations = relations(agentWorkspaces, ({ one, many }) => ({
  drive: one(drives, {
    fields: [agentWorkspaces.driveId],
    references: [drives.id],
  }),
  owner: one(users, {
    fields: [agentWorkspaces.ownerId],
    references: [users.id],
  }),
  /** The persistent environment this session runs inside, or none. The FK lives on this side, so the relation does too — see `driveEnvsRelations`. */
  env: one(driveEnvs, {
    fields: [agentWorkspaces.envId],
    references: [driveEnvs.id],
  }),
  // NO `conversations: many(...)`. A workspace hosts threads, but the row that
  // says so is a node in `agent_workspace_nodes` (`targetKind = 'chat'`), not a
  // FK on `conversations` — that column was dropped at 0256. Membership is not
  // a relation Drizzle can infer, and asking it to would resurrect the second
  // structure this epic exists to delete.
  shells: many(agentWorkspaceShells),
}));

export const agentWorkspaceShellsRelations = relations(agentWorkspaceShells, ({ one }) => ({
  workspace: one(agentWorkspaces, {
    fields: [agentWorkspaceShells.workspaceId],
    references: [agentWorkspaces.id],
  }),
  owner: one(users, {
    fields: [agentWorkspaceShells.ownerId],
    references: [users.id],
  }),
}));

export type AgentWorkspace = typeof agentWorkspaces.$inferSelect;
export type NewAgentWorkspace = typeof agentWorkspaces.$inferInsert;
export type AgentWorkspaceShell = typeof agentWorkspaceShells.$inferSelect;
export type NewAgentWorkspaceShell = typeof agentWorkspaceShells.$inferInsert;
