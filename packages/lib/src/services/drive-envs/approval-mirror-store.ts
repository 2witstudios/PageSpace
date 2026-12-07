/**
 * The server's mirror of a local environment's durable approvals — the store
 * over `drive_env_approvals` (GA wave 3, leaf 5). See the table docblock:
 * visibility and revocation only; the machine's file is authoritative for
 * ALLOW and nothing here can send an approval TO a machine (a source-scan
 * test on the account routes pins that).
 *
 * Three writers: the click route (`remember`, when the re-issued grant ran),
 * the revoke path (`markRevoked` on the owner's decision, `markAcknowledged`
 * on the machine's SIGNED ack), and the hello (`reconcile`, LEN-36: the
 * approvals the machine says it holds, in bytes it signed — added when the
 * mirror lacks them, expired when the machine no longer holds them). One replay reader: `listUnacknowledgedRevokes`,
 * what the socket route sends again on the daemon's next hello before any
 * grant for that env is signed.
 */
import { DRIVE_ENV_APPROVALS_LISTING_LIMIT, type DriveEnvApprovalDTO } from '../../drive-envs/env-contract';
import { reconcileApprovalMirror, summarizeHeldApproval, type HeldApprovals } from '../../env-bridge/held-approvals';

/** `chat` (LEN-3) is remembered for one conversation and, like `session`, lives only in the daemon process that holds it. */
export type MirroredApprovalScope = 'chat' | 'session' | '30d' | 'until_revoked';
/** `click`: recorded by the click route. `computer`: found in the machine's signed hello with no row here (LEN-36). */
export type MirroredApprovalOrigin = 'click' | 'computer';

export interface DriveEnvApprovalRecord {
  id: string;
  envId: string;
  userId: string | null;
  op: string;
  summary: string;
  scope: MirroredApprovalScope;
  origin: MirroredApprovalOrigin;
  /** A `chat` or `session` row's daemon process; NULL for durable scopes. */
  daemonEpoch: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  revokedBy: string | null;
  revokeAcknowledgedAt: Date | null;
  revokeRemoved: number | null;
  /** The owner decided, the machine has not signed for it: the approval may still be held there (Codex P1 #4, review round 1). Derived. */
  revokePending: boolean;
}

/** With the env's drive, for the account page (which links each row to its drive settings page). */
export interface DriveEnvApprovalWithEnv extends DriveEnvApprovalRecord {
  driveId: string;
  envName: string;
  envLabel: string;
}

export interface RememberApprovalInput {
  id: string;
  envId: string;
  userId: string;
  op: string;
  summary: string;
  scope: MirroredApprovalScope;
  /** For a `chat` or `session` scope: the env's current daemon epoch (from its last hello). Ignored for durable scopes. */
  daemonEpoch?: string | null;
  createdAt: Date;
  expiresAt: Date | null;
}

export interface ApprovalMirrorStore {
  /** The click ran: mirror what the machine remembered. Idempotent on `id`. */
  remember(input: RememberApprovalInput): Promise<DriveEnvApprovalRecord>;
  /** The owner's (or an admin's) decision, whatever the machine said. Idempotent: the first stamp stays. @returns the row, or null when unknown. */
  markRevoked(input: { id: string; envId: string; by: string; now: Date }): Promise<DriveEnvApprovalRecord | null>;
  /** The machine's SIGNED ack landed. Only a revoked row takes it. @returns the row, or null when unknown / not revoked. */
  markAcknowledged(input: { id: string; envId: string; removed: number; now: Date }): Promise<DriveEnvApprovalRecord | null>;
  /** Revokes owed to the machine: `revokedAt` set, `revokeAcknowledgedAt` not — what the hello replays. */
  listUnacknowledgedRevokes(envId: string): Promise<DriveEnvApprovalRecord[]>;
  /** In force as the machine sees it (not acknowledged-revoked, not expired; revoked-but-unacked rows included and flagged), newest first, bounded. */
  listActiveForEnv(input: { envId: string; now: Date; limit: number }): Promise<DriveEnvApprovalRecord[]>;
  /** In force across every env the user OWNS (never merely requested on), newest first, bounded — the account page. */
  listActiveForOwner(input: { ownerId: string; now: Date; limit: number }): Promise<DriveEnvApprovalWithEnv[]>;
  /** One row, for the revoke path to answer with. */
  findById(id: string): Promise<DriveEnvApprovalRecord | null>;
  /**
   * A hello from daemon process `epoch` (Codex P2 #7): every `session`-scoped
   * row of this env held by a DIFFERENT process is expired now — the machine
   * forgot them when that process exited. Rows of the same epoch (a reconnect
   * without restart) and every durable row are untouched. @returns rows expired.
   */
  expireSessionRowsForOtherEpoch(input: { envId: string; epoch: string; now: Date }): Promise<number>;
  /**
   * LEN-36: make this env's mirror match the approvals the machine attested in
   * its SIGNED hello (`reconcileApprovalMirror`) — add what is missing as
   * `origin: 'computer'`, take the machine's expiry for a held row, and, only
   * when the list is complete, expire rows it no longer holds. Revoked rows are
   * the revoke replay's and are never touched. Visibility only: nothing here
   * reaches the machine.
   */
  reconcile(input: { envId: string; held: HeldApprovals; daemonEpoch: string; /** When the hello arrived: rows written after it are never dropped. */ now: Date }): Promise<ApprovalMirrorReconcileResult>;
}

export interface ApprovalMirrorReconcileResult {
  added: number;
  aligned: number;
  dropped: number;
  /** A newer hello from another daemon process had already been recorded: nothing was applied. */
  superseded: boolean;
}

export const APPROVAL_MIRROR_LIST_LIMIT = 100;
/**
 * The listings' bound (LEN-36): above what one computer can attest
 * (`MAX_HELD_APPROVALS`, 200), so an environment's list shows every approval
 * its computer reports. The OWNER listing spans all of an owner's computers and
 * is capped here too — newest first — and the account page says so when full.
 */
export const APPROVAL_MIRROR_LISTING_LIMIT = DRIVE_ENV_APPROVALS_LISTING_LIMIT;
/** Longest `summary` stored — a rendering for a list, not a transcript. */
export const APPROVAL_SUMMARY_MAX_CHARS = 512;

/** `chat` (LEN-3) and `session` live in one daemon process and carry its epoch. */
function isProcessScope(scope: MirroredApprovalScope): boolean {
  return scope === 'chat' || scope === 'session';
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** The row as served to the owner: ISO timestamps; the `id` is what a revoke names. */
export function toDriveEnvApprovalDTO(row: DriveEnvApprovalRecord, env?: { driveId: string; envName: string; envLabel: string }): DriveEnvApprovalDTO {
  return {
    id: row.id,
    envId: row.envId,
    driveId: env?.driveId ?? null,
    envName: env?.envName ?? null,
    envLabel: env?.envLabel ?? null,
    userId: row.userId,
    op: row.op,
    summary: row.summary,
    scope: row.scope,
    origin: row.origin,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt === null ? null : row.expiresAt.toISOString(),
    revokedAt: row.revokedAt === null ? null : row.revokedAt.toISOString(),
    revokeAcknowledgedAt: row.revokeAcknowledgedAt === null ? null : row.revokeAcknowledgedAt.toISOString(),
    revokePending: row.revokePending,
  };
}

/** Production DB-backed implementation; lazy imports so a test with a fake never loads the DB graph. */
export async function createDbApprovalMirrorStore(): Promise<ApprovalMirrorStore> {
  const [{ db }, { eq, ne, and, or, inArray, isNull, isNotNull, gt, lt, desc }, { driveEnvApprovals }, { driveEnvLocal }, { driveEnvs }, { users }] = await Promise.all([
    import('@pagespace/db/db'),
    import('@pagespace/db/operators'),
    import('@pagespace/db/schema/drive-env-approvals'),
    import('@pagespace/db/schema/drive-env-local'),
    import('@pagespace/db/schema/drive-envs'),
    import('@pagespace/db/schema/auth'),
  ]);

  const asRecord = (row: typeof driveEnvApprovals.$inferSelect): DriveEnvApprovalRecord => ({
    id: row.id,
    envId: row.envId,
    userId: row.userId,
    op: row.op,
    summary: row.summary,
    scope: row.scope as MirroredApprovalScope,
    origin: row.origin,
    daemonEpoch: row.daemonEpoch,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    revokedBy: row.revokedBy,
    revokeAcknowledgedAt: row.revokeAcknowledgedAt,
    revokeRemoved: row.revokeRemoved,
    revokePending: row.revokedAt !== null && row.revokeAcknowledgedAt === null,
  });

  // "In force" as the MACHINE sees it (Codex P1 #4, review round 1): a row leaves the listings only once the
  // machine has ACKNOWLEDGED its revoke (or it expired). A revoked-but-unacknowledged row stays, flagged
  // `revokePending` — the list must never say "none in force" while the machine may still hold one.
  const inForce = (now: Date) => and(isNull(driveEnvApprovals.revokeAcknowledgedAt), or(isNull(driveEnvApprovals.expiresAt), gt(driveEnvApprovals.expiresAt, now)));

  return {
    async remember(input) {
      const [row] = await db
        .insert(driveEnvApprovals)
        .values({ id: input.id, envId: input.envId, userId: input.userId, op: input.op, summary: clip(input.summary, APPROVAL_SUMMARY_MAX_CHARS), scope: input.scope, daemonEpoch: isProcessScope(input.scope) ? (input.daemonEpoch ?? null) : null, createdAt: input.createdAt, expiresAt: input.expiresAt })
        // The click route speaks for a click: a row the hello reconcile added first for this same approval (a reconnect
        // while the click ran) was a click all along, so it takes `origin: 'click'`. Only within the same env.
        .onConflictDoUpdate({ target: driveEnvApprovals.id, set: { origin: 'click', summary: clip(input.summary, APPROVAL_SUMMARY_MAX_CHARS) }, setWhere: and(eq(driveEnvApprovals.envId, input.envId), eq(driveEnvApprovals.origin, 'computer')) })
        .returning();
      if (row) return asRecord(row);
      const [existing] = await db.select().from(driveEnvApprovals).where(eq(driveEnvApprovals.id, input.id)).limit(1);
      return asRecord(existing!);
    },

    // Both writes are scoped to the env the caller authorized against, never
    // to the id alone: an id from ANOTHER env must not be stamped revoked (and
    // queued for replay) or acknowledged (and hidden) by this env's revoke
    // (Codex P1 on #2590).
    async markRevoked({ id, envId, by, now }) {
      const [row] = await db
        .update(driveEnvApprovals)
        .set({ revokedAt: now, revokedBy: by })
        .where(and(eq(driveEnvApprovals.id, id), eq(driveEnvApprovals.envId, envId), isNull(driveEnvApprovals.revokedAt)))
        .returning();
      if (row) return asRecord(row);
      const [existing] = await db.select().from(driveEnvApprovals).where(and(eq(driveEnvApprovals.id, id), eq(driveEnvApprovals.envId, envId))).limit(1);
      return existing ? asRecord(existing) : null;
    },

    async markAcknowledged({ id, envId, removed, now }) {
      const [row] = await db
        .update(driveEnvApprovals)
        .set({ revokeAcknowledgedAt: now, revokeRemoved: removed })
        // Only a revoked, not-yet-acknowledged row takes the ack (the CHECK forbids the other order anyway).
        .where(and(eq(driveEnvApprovals.id, id), eq(driveEnvApprovals.envId, envId), isNotNull(driveEnvApprovals.revokedAt), isNull(driveEnvApprovals.revokeAcknowledgedAt)))
        .returning();
      return row ? asRecord(row) : null;
    },

    async listUnacknowledgedRevokes(envId) {
      const rows = await db
        .select()
        .from(driveEnvApprovals)
        .where(and(eq(driveEnvApprovals.envId, envId), isNotNull(driveEnvApprovals.revokedAt), isNull(driveEnvApprovals.revokeAcknowledgedAt)))
        .orderBy(driveEnvApprovals.revokedAt)
        .limit(APPROVAL_MIRROR_LIST_LIMIT);
      return rows.map(asRecord);
    },

    async listActiveForEnv({ envId, now, limit }) {
      const rows = await db
        .select()
        .from(driveEnvApprovals)
        .where(and(eq(driveEnvApprovals.envId, envId), inForce(now)))
        .orderBy(desc(driveEnvApprovals.createdAt))
        .limit(Math.min(limit, APPROVAL_MIRROR_LISTING_LIMIT));
      return rows.map(asRecord);
    },

    async listActiveForOwner({ ownerId, now, limit }) {
      const rows = await db
        .select({ approval: driveEnvApprovals, driveId: driveEnvs.driveId, envName: driveEnvs.name, envLabel: driveEnvLocal.label })
        .from(driveEnvApprovals)
        .innerJoin(driveEnvLocal, eq(driveEnvLocal.envId, driveEnvApprovals.envId))
        .innerJoin(driveEnvs, eq(driveEnvs.id, driveEnvApprovals.envId))
        .where(and(eq(driveEnvLocal.ownerId, ownerId), inForce(now)))
        .orderBy(desc(driveEnvApprovals.createdAt))
        .limit(Math.min(limit, APPROVAL_MIRROR_LISTING_LIMIT));
      return rows.map((row) => ({ ...asRecord(row.approval), driveId: row.driveId, envName: row.envName, envLabel: row.envLabel }));
    },

    async findById(id) {
      const [row] = await db.select().from(driveEnvApprovals).where(eq(driveEnvApprovals.id, id)).limit(1);
      return row ? asRecord(row) : null;
    },

    async expireSessionRowsForOtherEpoch({ envId, epoch, now }) {
      const rows = await db
        .update(driveEnvApprovals)
        .set({ expiresAt: now })
        // Process-bound rows only (`chat` and `session`); a different (or unknown) epoch; not already expired.
        .where(and(eq(driveEnvApprovals.envId, envId), inArray(driveEnvApprovals.scope, ['chat', 'session']), or(isNull(driveEnvApprovals.daemonEpoch), ne(driveEnvApprovals.daemonEpoch, epoch)), or(isNull(driveEnvApprovals.expiresAt), gt(driveEnvApprovals.expiresAt, now))))
        .returning({ id: driveEnvApprovals.id });
      return rows.length;
    },

    async reconcile({ envId, held, daemonEpoch, now }) {
      return db.transaction(async (tx) => {
        // A newer hello from ANOTHER daemon process already took this env over (its epoch is the one recorded): this
        // list is stale, and applying it could restore a chat or session row the new process does not hold. The row is
        // read FOR SHARE, so a newer hello's `recordHello` (an UPDATE of it) waits until this whole reconcile commits:
        // the check and the writes are one step, never check-then-act.
        const [current] = await tx.select({ daemonEpoch: driveEnvLocal.daemonEpoch }).from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId)).limit(1).for('share');
        if (current === undefined || current.daemonEpoch !== daemonEpoch) return { added: 0, aligned: 0, dropped: 0, superseded: true };
        const heldIds = held.entries.map((entry) => entry.id);
        // Expired computer rows are read too, so a complete hello can delete the ones the machine no longer holds;
        // expired click rows stay out — they are the owner's record and are kept.
        const reconcilable = and(isNull(driveEnvApprovals.revokedAt), or(inForce(now), eq(driveEnvApprovals.origin, 'computer')));
        const mirror = await tx
          .select({ id: driveEnvApprovals.id, expiresAt: driveEnvApprovals.expiresAt, revokedAt: driveEnvApprovals.revokedAt, createdAt: driveEnvApprovals.createdAt, origin: driveEnvApprovals.origin })
          .from(driveEnvApprovals)
          .where(and(eq(driveEnvApprovals.envId, envId), heldIds.length > 0 ? or(inArray(driveEnvApprovals.id, heldIds), reconcilable) : reconcilable));
        const plan = reconcileApprovalMirror({ mirror, held, now });

        let added = 0;
        if (plan.add.length > 0) {
          // The principal is the machine's word; it names a PageSpace user only if one exists (the FK), else the row records none.
          const named = [...new Set(plan.add.map((entry) => entry.userId))];
          const known = new Set((await tx.select({ id: users.id }).from(users).where(inArray(users.id, named))).map((row) => row.id));
          const inserted = await tx
            .insert(driveEnvApprovals)
            .values(plan.add.map((entry) => ({
              id: entry.id,
              envId,
              userId: known.has(entry.userId) ? entry.userId : null,
              op: entry.op,
              summary: clip(summarizeHeldApproval(entry), APPROVAL_SUMMARY_MAX_CHARS),
              scope: entry.scope,
              origin: 'computer' as const,
              daemonEpoch: isProcessScope(entry.scope) ? daemonEpoch : null,
              createdAt: new Date(entry.createdAt),
              expiresAt: entry.expiresAt === null ? null : new Date(entry.expiresAt),
            })))
            // An id already used by ANOTHER env's row is that row's: never overwritten, never moved.
            .onConflictDoNothing({ target: driveEnvApprovals.id })
            .returning({ id: driveEnvApprovals.id });
          added = inserted.length;
        }

        let aligned = 0;
        for (const { id, expiresAt, scope } of plan.align) {
          const rows = await tx
            .update(driveEnvApprovals)
            // A process-bound row the machine still holds belongs to the process that just said hello.
            .set({ expiresAt, daemonEpoch: isProcessScope(scope) ? daemonEpoch : null })
            .where(and(eq(driveEnvApprovals.id, id), eq(driveEnvApprovals.envId, envId), isNull(driveEnvApprovals.revokedAt)))
            .returning({ id: driveEnvApprovals.id });
          aligned += rows.length;
        }

        let dropped = 0;
        if (plan.drop.length > 0) {
          const dropIds = [...plan.drop];
          // A row only a hello ever wrote (`computer`) records nothing but what the machine said: once the machine no
          // longer holds it, it is DELETED, so a daemon reconnecting with fresh ids cannot grow the table without bound.
          const deleted = await tx
            .delete(driveEnvApprovals)
            .where(and(eq(driveEnvApprovals.envId, envId), inArray(driveEnvApprovals.id, dropIds), isNull(driveEnvApprovals.revokedAt), eq(driveEnvApprovals.origin, 'computer')))
            .returning({ id: driveEnvApprovals.id });
          // A click row is the owner's own decision: it is expired, not deleted, and kept for the record (and Art 15).
          // Only rows written strictly before the hello arrived — a click recorded while this ran (or in the same
          // millisecond) may be newer than the list.
          const expired = await tx
            .update(driveEnvApprovals)
            .set({ expiresAt: now })
            .where(and(eq(driveEnvApprovals.envId, envId), inArray(driveEnvApprovals.id, dropIds), isNull(driveEnvApprovals.revokedAt), eq(driveEnvApprovals.origin, 'click'), lt(driveEnvApprovals.createdAt, now)))
            .returning({ id: driveEnvApprovals.id });
          dropped = deleted.length + expired.length;
        }
        return { added, aligned, dropped, superseded: false };
      });
    },
  };
}
