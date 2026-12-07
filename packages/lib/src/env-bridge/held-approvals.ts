/**
 * The approvals a machine HOLDS, as it attests them in its signed hello
 * (LEN-36), and the server's reconciliation of its mirror against them.
 *
 * The approvals list in PageSpace is a MIRROR (`drive_env_approvals`) of what
 * the machine stores. Until LEN-36 only the click route wrote it, so an
 * approval the server never recorded — one a compromised server minted
 * (R-13), one made at the terminal prompt, or a row that was lost — was in
 * no list and could not be revoked from one. Now, on every connect, the
 * daemon lists what it would honour right now inside the hello it signs, and
 * the server makes the mirror match: it ADDS what it was missing (marked as
 * found on the computer), ALIGNS what it had hidden or mis-dated, and DROPS
 * what the machine no longer holds.
 *
 * One direction only. This list travels machine → server; nothing here, and
 * no frame, carries an approval the other way. The machine's own file stays
 * the one authority for ALLOW: a mirror row added by this sync can be SEEN and
 * REVOKED, never honoured (`__tests__/invariants.test.ts` in the CLI pins
 * that the hello only reads the approvals store).
 *
 * Pure: no I/O. The daemon calls `heldApprovals`; the server's mirror store
 * calls `reconcileApprovalMirror`.
 */
import { z } from 'zod';
import { GRANT_OPS } from './grant';
import type { DurableApproval } from './approval-scopes';

/**
 * Bounds. One frame is at most 1 MiB of UTF-8, and the per-field bounds below
 * count UTF-16 units — a path of 3-byte characters, or control characters that
 * JSON escapes to 6, could push 200 × 8 × 256 past it and leave the computer
 * unable to connect at all. So the daemon also stops at a UTF-8 byte budget for
 * the whole list. Over either bound it sends the newest and says the list is
 * not `complete`, and the server then adds and aligns but drops nothing — an
 * approval it was not told about is never assumed gone.
 */
export const MAX_HELD_APPROVALS = 200;
/** The most serialized UTF-8 bytes the list may take in one hello — half a frame, so the rest of the hello always fits. */
export const MAX_HELD_APPROVALS_BYTES = 512 * 1024;
/** Subjects past this are not sent: they name what the list SHOWS, never what the machine honours, so the summary says "and N more". */
export const MAX_HELD_APPROVAL_SUBJECTS = 8;
/** A subject longer than this is clipped for display, with a trailing ellipsis. */
export const MAX_HELD_SUBJECT_CHARS = 256;
const MAX_HELD_ID_CHARS = 256;

/** `once` is never remembered, so it is never held. */
export const HELD_APPROVAL_SCOPES = ['chat', 'session', '30d', 'until_revoked'] as const;
export type HeldApprovalScope = (typeof HELD_APPROVAL_SCOPES)[number];

const heldId = z.string().min(1).max(MAX_HELD_ID_CHARS);
const epochMs = z.number().int().nonnegative();

export const heldApprovalSchema = z.object({
  /** The approval id the machine keyed it on — what a revoke names on both sides. */
  id: heldId,
  /** The principal the approval is for. */
  userId: heldId,
  op: z.enum(GRANT_OPS),
  scope: z.enum(HELD_APPROVAL_SCOPES),
  /** What it covers (`exec:<program>`, `exact:<digest>`, `root:<folder>`, `file:<path>`, `builtin:<name>`), at most MAX_HELD_APPROVAL_SUBJECTS. */
  subjects: z.array(z.string().min(1).max(MAX_HELD_SUBJECT_CHARS)).min(1).max(MAX_HELD_APPROVAL_SUBJECTS),
  /** How many subjects the approval covers in all; more than `subjects.length` when the list was cut. */
  subjectCount: z.number().int().positive(),
  createdAt: epochMs,
  expiresAt: epochMs.nullable(),
});

export const heldApprovalsSchema = z
  .object({
    /** `false` when the machine holds more approvals than it sent: the server must then drop nothing. */
    complete: z.boolean(),
    entries: z.array(heldApprovalSchema).max(MAX_HELD_APPROVALS),
  })
  .refine((held) => new Set(held.entries.map((entry) => entry.id)).size === held.entries.length, { message: 'duplicate approval id' })
  .refine((held) => held.entries.every((entry) => entry.subjectCount >= entry.subjects.length), { message: 'subjectCount below subjects sent' });

export type HeldApproval = z.infer<typeof heldApprovalSchema>;
export type HeldApprovals = z.infer<typeof heldApprovalsSchema>;

function clipSubject(subject: string): string {
  return subject.length > MAX_HELD_SUBJECT_CHARS ? `${subject.slice(0, MAX_HELD_SUBJECT_CHARS - 1)}…` : subject;
}

/**
 * What the daemon attests for ONE env: every approval of that env in force at
 * `now`, one entry per approval id (a click that named several programs is
 * several rows on the machine and one approval here), newest first, bounded.
 * The approvals file is per machine, not per enrollment, so a computer enrolled
 * in two environments holds rows of both: only the rows of the env this hello
 * is for are its business (the matcher honours a row only for its own env).
 */
export function heldApprovals(rows: readonly DurableApproval[], envId: string, now: number): HeldApprovals {
  const groups = new Map<string, { row: DurableApproval; subjects: string[] }>();
  for (const row of rows) {
    if (row.envId !== envId) continue;
    if (row.scope === 'once') continue;
    if (row.expiresAt !== null && row.expiresAt <= now) continue;
    const group = groups.get(row.approvalId);
    if (group === undefined) groups.set(row.approvalId, { row, subjects: [row.subject] });
    else if (!group.subjects.includes(row.subject)) group.subjects.push(row.subject);
  }
  const all = [...groups.values()].sort((a, b) => b.row.createdAt - a.row.createdAt || (a.row.approvalId < b.row.approvalId ? -1 : 1));
  const entries: HeldApproval[] = [];
  let bytes = 0;
  for (const { row, subjects } of all) {
    if (entries.length === MAX_HELD_APPROVALS) break;
    const entry: HeldApproval = {
      id: row.approvalId,
      userId: row.userId,
      op: row.op,
      scope: row.scope as HeldApprovalScope,
      subjects: subjects.slice(0, MAX_HELD_APPROVAL_SUBJECTS).map(clipSubject),
      subjectCount: subjects.length,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
    };
    // A row the server's schema would refuse (an id or user id past its bound, say, from a hand-edited file) would make
    // the whole hello malformed and the computer unable to connect: leave it out, and say the list is not complete.
    if (!heldApprovalSchema.safeParse(entry).success) continue;
    // +1 for the separating comma. Measured as the wire measures it: UTF-8 bytes of the JSON.
    const size = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
    if (bytes + size > MAX_HELD_APPROVALS_BYTES) break;
    bytes += size;
    entries.push(entry);
  }
  return { complete: entries.length === all.length, entries };
}

/** The canonical value the hello signature covers: every field, in a fixed order, from the typed value. */
export function canonicalHeldApprovals(held: HeldApprovals): unknown {
  return {
    complete: held.complete,
    entries: held.entries.map((entry) => ({
      id: entry.id,
      userId: entry.userId,
      op: entry.op,
      scope: entry.scope,
      subjects: [...entry.subjects],
      subjectCount: entry.subjectCount,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
    })),
  };
}

/** One subject, as a person reads it in the approvals list. */
export function describeSubject(subject: string): string {
  const colon = subject.indexOf(':');
  const kind = colon === -1 ? '' : subject.slice(0, colon);
  const value = colon === -1 ? subject : subject.slice(colon + 1);
  switch (kind) {
    case 'exec':
      return value;
    case 'builtin':
      return `${value} (shell built-in)`;
    case 'exact':
      return 'one exact command line';
    case 'root':
      return `files in ${value}`;
    case 'file':
      return value;
    default:
      return subject;
  }
}

/** The list's one-line summary of a held approval, in the click route's shape (`<op>: …`). */
export function summarizeHeldApproval(entry: Pick<HeldApproval, 'op' | 'subjects' | 'subjectCount'>): string {
  const more = entry.subjectCount - entry.subjects.length;
  return `${entry.op}: ${entry.subjects.map(describeSubject).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** What the reconciliation needs of a mirror row of THIS env. */
export interface MirrorRowView {
  readonly id: string;
  readonly expiresAt: Date | null;
  /** The owner's revoke decision. A revoked row belongs to the revoke replay and is never touched here. */
  readonly revokedAt: Date | null;
  /** When the row was written. A CLICK row newer than the hello is one the list could not have known about. */
  readonly createdAt: Date;
  /** `click` rows carry the server's clock; `computer` rows the machine's, and were added by an earlier hello. */
  readonly origin: 'click' | 'computer';
}

export interface MirrorReconcilePlan {
  /** Held, no mirror row of this env: insert as found on the computer. */
  readonly add: readonly HeldApproval[];
  /** Held, mirror row not revoked, expiry differs (including a row an earlier sync or a restart hid): take the machine's expiry. */
  readonly align: ReadonlyArray<{ readonly id: string; readonly expiresAt: Date | null; readonly scope: HeldApprovalScope }>;
  /** Not revoked, not held — only when the held list is complete: a click row in force and written before the hello (expire now), or any computer row (delete). */
  readonly drop: readonly string[];
}

/**
 * Make the mirror match what the machine holds. `mirror` must be every row of
 * this env whose id is held, every row of this env in force at `now`, and
 * every unrevoked `computer` row of this env (expired ones included).
 * `now` is when the hello ARRIVED: the reconciliation runs after it, so a click
 * recorded in between (a row created after `now`) is newer than the list and is
 * never dropped by it.
 */
export function reconcileApprovalMirror(input: { readonly mirror: readonly MirrorRowView[]; readonly held: HeldApprovals; readonly now: Date }): MirrorReconcilePlan {
  const byId = new Map(input.mirror.map((row) => [row.id, row]));
  const heldIds = new Set(input.held.entries.map((entry) => entry.id));
  const nowMs = input.now.getTime();

  const add: HeldApproval[] = [];
  const align: Array<{ id: string; expiresAt: Date | null; scope: HeldApprovalScope }> = [];
  for (const entry of input.held.entries) {
    // Already past its expiry on arrival: the machine will not honour it either. Never ADD such a row — but a mirror
    // row still showing it in force must take that expiry, or it would stay listed as active (and, being held, never drop).
    const expiredOnArrival = entry.expiresAt !== null && entry.expiresAt <= nowMs;
    const row = byId.get(entry.id);
    if (row === undefined) {
      if (!expiredOnArrival) add.push(entry);
      continue;
    }
    if (row.revokedAt !== null) continue;
    const rowExpiry = row.expiresAt === null ? null : row.expiresAt.getTime();
    if (rowExpiry !== entry.expiresAt) align.push({ id: entry.id, expiresAt: entry.expiresAt === null ? null : new Date(entry.expiresAt), scope: entry.scope });
  }

  const drop: string[] = [];
  if (input.held.complete) {
    for (const row of input.mirror) {
      if (heldIds.has(row.id) || row.revokedAt !== null) continue;
      if (row.origin === 'click') {
        // An expired click row is the owner's record and stays as it is.
        if (row.expiresAt !== null && row.expiresAt.getTime() <= nowMs) continue;
        // Only a click row is server-stamped. One stamped at or after the hello's arrival — the same millisecond
        // included — may be newer than the list, so it is left for the next hello to settle.
        if (row.createdAt.getTime() >= nowMs) continue;
      }
      // A computer row (added by an EARLIER hello, whatever the machine's clock said) the machine no longer holds is
      // dropped even once expired — the store deletes it, so expired found rows do not pile up.
      drop.push(row.id);
    }
  }
  return { add, align, drop };
}
