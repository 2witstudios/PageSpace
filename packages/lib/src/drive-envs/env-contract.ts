/**
 * The drive-environment wire contract — the DTO every client is served, and the
 * one validator each side parses with.
 *
 * The rule `session-contract.ts` established governs this module too: a shape
 * that crosses a process boundary is declared ONCE, here, and never restated at
 * a route. `Date` never crosses the boundary (ISO-8601 strings only).
 *
 * **The name is part of the contract, not a label.** `(driveId, name)` is UNIQUE
 * on `drive_envs` — the deliberate exception to the repo's "ids address, names
 * label" rule, because an environment is a target humans and pipelines name out
 * loud ("promote to staging"). So the name is validated HERE, at the boundary,
 * rather than left to the database's unique index to reject after the fact: a
 * blank or whitespace-only name is a 400, not a row.
 *
 * There is deliberately NO `kind` field: dev / staging / prod are use cases
 * expressed by NAMING an env (see the `drive_envs` table docblock, which explains
 * why the enum was deleted rather than never written). There IS a `substrate`
 * field, which is a different axis — WHAT RUNS the env: `'sprite'` (the default,
 * every pre-existing env) or `'local'`, the user's own machine reached through
 * the zero-trust bridge (Local Environments epic). A local env additionally
 * carries a human `label` for the machine, and reports a CONNECTION status
 * (`connecting|connected|disconnected`, derived from the bridge socket) instead
 * of a Sprite status; the two vocabularies never mix on one DTO.
 */

import { z } from 'zod';
import { GRANT_OPS } from '../env-bridge/grant';
import { accessLevelSchema } from '../env-bridge/access-level';
import { agentExceptionSchema, agentExceptionsSchema } from '../env-bridge/agent-exceptions';

/** Longest environment name accepted. Long enough for `staging-eu-west` and its kin, short enough to render in a sidebar row. */
export const MAX_DRIVE_ENV_NAME_LENGTH = 64;

/** Longest machine label accepted for a local env ("jono-macstudio"). */
export const MAX_DRIVE_ENV_LABEL_LENGTH = 64;

/**
 * The most environments one listing returns — and, because the store's list
 * query carries it as a LIMIT, the most a drive's listing can ever show.
 *
 * It is also the CEILING ON THE CEILING: `quota.ts` clamps every per-tier
 * `DRIVE_ENV_LIMIT_*` to this number, so no payer can hold more environments
 * than a listing can display. That coupling is deliberate and load-bearing. An
 * env row that exists but never appears is a machine the drive is paying for
 * with no surface that admits it exists — strictly worse than a refused create
 * — and a
 * per-payer ceiling above a per-drive listing cap is exactly how you get one,
 * since nothing stops a payer concentrating their envs in a single drive. (The
 * cost is real from creation even though the app's storage meter does not read
 * `drive_envs` yet — see `checkDriveEnvAllowance`.)
 *
 * Raising this is therefore the FIRST half of raising any tier ceiling past
 * 100; paginating the listing is the alternative, and would let the two numbers
 * come apart safely.
 */
export const MAX_DRIVE_ENVS_LISTED = 100;

/**
 * An environment name as accepted from a client: trimmed, non-empty, bounded.
 *
 * Trimming is part of the schema rather than a call-site habit because the
 * uniqueness that makes a name an ADDRESS is the database's, and `staging` vs
 * `staging ` would otherwise be two distinct rows a user cannot tell apart.
 */
export const driveEnvNameSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(z.string().min(1).max(MAX_DRIVE_ENV_NAME_LENGTH));

/** A local env's machine label: trimmed, non-empty, bounded. A label, never an address. */
export const driveEnvLabelSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(z.string().min(1).max(MAX_DRIVE_ENV_LABEL_LENGTH));

/**
 * The closed substrate set. Declared here AND on the schema (`drive-envs.ts`)
 * rather than imported: this module is the wire contract, shared with browser
 * and CLI clients, so it stays zod-only with no Drizzle import. The contract
 * test pins the two declarations equal.
 */
export const DRIVE_ENV_SUBSTRATES = ['sprite', 'local'] as const;
export const driveEnvSubstrateSchema = z.enum(DRIVE_ENV_SUBSTRATES);
/** @public Public contract type for the local-environments epic (#2590). */
export type DriveEnvSubstrate = z.infer<typeof driveEnvSubstrateSchema>;

/**
 * The Sprite states an environment can be reported in, DERIVED from its pointer
 * columns and never stored (`deriveDriveEnvStatus`).
 *
 * Three, not the session surface's four:
 *
 *  - `'none'` — never provisioned. The state a freshly-created env sits in until
 *    the first session runs inside it (envs provision lazily).
 *  - `'running'` — a Sprite is linked. INCLUDING a hibernating one: idle Sprites
 *    hibernate and wake on demand, which is invisible to the user.
 *  - `'stopped'` — the Sprite was torn down (a rebuild in flight, or a reclaim),
 *    and the ENV ROW SURVIVES. This is where the session vocabulary stops
 *    fitting: a session's equivalent state is `'ended'`, a terminal fact about
 *    the session itself, whereas an env outliving its machine is the entire
 *    point of an env. Reusing the word would tell a client the environment was
 *    over when it is merely idle between machines.
 *
 * `'starting'` is deliberately absent for the same reason it is absent from
 * `SandboxStatus`: provisioning happens inside ONE call, so there is no
 * persisted in-flight state to read.
 */
export const DRIVE_ENV_SPRITE_STATUSES = ['none', 'running', 'stopped'] as const;

/**
 * The CONNECTION states a local env can be reported in, derived from
 * `drive_env_local.lastSeenAt` plus the live bridge-socket registry — never
 * stored. `'connecting'` is a socket mid-handshake; `'connected'` an authorized
 * socket; `'disconnected'` none (including never-enrolled and revoked).
 */
export const DRIVE_ENV_LOCAL_STATUSES = ['connecting', 'connected', 'disconnected'] as const;
export type DriveEnvLocalStatus = (typeof DRIVE_ENV_LOCAL_STATUSES)[number];
export type DriveEnvSpriteStatus = (typeof DRIVE_ENV_SPRITE_STATUSES)[number];

/** Every status any env can report. Which subset applies is fixed by `substrate`. */
export const DRIVE_ENV_STATUSES = [...DRIVE_ENV_SPRITE_STATUSES, ...DRIVE_ENV_LOCAL_STATUSES] as const;

export const driveEnvStatusSchema = z.enum(DRIVE_ENV_STATUSES);
export type DriveEnvStatus = z.infer<typeof driveEnvStatusSchema>;

/**
 * The policy as SERVED on a local DTO: what the row holds, projected through
 * the strict parser (a stored value the parser refuses reads as deny-all).
 * Wider than the request schema on purpose — the row may hold any grant op
 * and `checkpoint` is a stored boolean — so a client reads the row's truth.
 */
export const driveEnvServerPolicyDtoSchema = z.object({
  ops: z.array(z.enum(GRANT_OPS)),
  checkpoint: z.boolean(),
});
export type DriveEnvServerPolicyDTO = z.infer<typeof driveEnvServerPolicyDtoSchema>;
/** What PageSpace may ask a local machine to do, as the services pass it around: the stored allow-set, derived from the access level. */
export type DriveEnvServerPolicy = DriveEnvServerPolicyDTO;

/**
 * The computer's access level as a client sends it (LEN-7): the same closed
 * set the pure core decides on, imported so the two can never drift.
 */
export const driveEnvAccessLevelSchema = accessLevelSchema;
export type DriveEnvAccessLevel = z.infer<typeof driveEnvAccessLevelSchema>;
/**
 * One per-agent exception as a client sends it (LEN-13): the same closed shape
 * the pure core decides on. `ask_me` is offered only while the computer is at
 * Full access — a rule the route checks against the row, not the schema.
 */
export const driveEnvAgentExceptionSchema = agentExceptionSchema;
export type DriveEnvAgentExceptionDTO = z.infer<typeof driveEnvAgentExceptionSchema>;

/** Wire timestamps are ISO-8601 strings; `Date` never crosses the boundary. */
const isoTimestamp = z.string().datetime();

const driveEnvDtoBase = {
  /** `drive_envs.id` — the API address and the Sprite-key fold. */
  id: z.string().min(1),
  /** The owning drive. An env has no user-scoped form: it is drive-owned, drive-paid, drive-shared. */
  driveId: z.string().min(1),
  /** Unique within the drive — an address humans use, not a label. */
  name: z.string().min(1),
  /**
   * Whether the GLOBAL ASSISTANT may reach this environment (`drive_envs.
   * visibleToGlobalAssistant`). On the BASE, not on one substrate's arm: one
   * question, one answer, however the environment is run. Default false —
   * absence is never a grant — and it is visibility only, never authority:
   * for a local env, who may drive the machine is still its owner alone.
   */
  visibleToGlobalAssistant: z.boolean(),
  /**
   * The owner's default env, "Home": where the Global Assistant's and Imago's
   * sessions run, and the env a spawn picker preselects. Stays true across a
   * rename — the flag, not the name, is what makes it Home.
   */
  isHome: z.boolean(),
  createdAt: isoTimestamp,
};

/**
 * One drive environment as served to any client, discriminated by substrate.
 *
 * Deliberately NARROW: identity, ownership, name, substrate, derived status,
 * birthday — plus the machine label for a local env. No Sprite pointer, no
 * egress token, no storage measurement, no public key or fingerprint — those
 * are internal lifecycle, billing and identity facts, and a client that could
 * read `sandboxId` would be one step from addressing a VM by something other
 * than its env.
 */
export const driveEnvDtoSchema = z.discriminatedUnion('substrate', [
  z.object({
    ...driveEnvDtoBase,
    substrate: z.literal('sprite'),
    status: z.enum(DRIVE_ENV_SPRITE_STATUSES),
  }),
  z.object({
    ...driveEnvDtoBase,
    substrate: z.literal('local'),
    status: z.enum(DRIVE_ENV_LOCAL_STATUSES),
    /** Human name of the machine. */
    label: z.string().min(1),
    /**
     * Whether a machine has pinned its key. `false` is the AWAITING-ENROLLMENT
     * row: the one state in which a drive owner may ask for a fresh one-time
     * code (`POST …/envs/<id>/enrollment-code`). Carried as a fact rather than
     * folded into `status`, because a never-enrolled env and an enrolled one
     * whose machine is asleep are both `'disconnected'`, and only this
     * distinguishes them.
     */
    enrolled: z.boolean(),
    /** What PageSpace may ask this machine to do (`drive_env_local.serverPolicy`), as enforced at signing. Derived from the access level (LEN-7) and shown for completeness; the level is the control. */
    serverPolicy: driveEnvServerPolicyDtoSchema,
    /**
     * The computer's ACCESS LEVEL (LEN-7): `files_only`, `ask_me` or
     * `full_access` — the one knob for what an agent may do on it. `null` only
     * for a computer paired before access levels existed whose owner has not
     * chosen one yet; the settings row then asks them to.
     */
    accessLevel: driveEnvAccessLevelSchema.nullable(),
    /**
     * The level the MACHINE reported it effectively applies (LEN-8), from its
     * signed ack of the last update: the level, or lower when a policy file on
     * the computer lowers it. `null` until the first ack.
     */
    effectiveAccessLevel: driveEnvAccessLevelSchema.nullable(),
    /**
     * Per-agent exceptions (LEN-13): No access, or Ask me on a Full access
     * computer, for the global assistant or one custom agent page. Empty by
     * default. An exception can only lower what the computer allows.
     */
    agentExceptions: z.array(driveEnvAgentExceptionSchema),
    /**
     * The user who enrolled the machine (`drive_env_local.ownerId`) — the ONLY
     * person who may drive, approve, stop or edit it ([D-6], invariant 13).
     * Carried so a client can tell "this is my machine" from "this is a
     * colleague's" without a second read: the sidebar shows the activity
     * panel to the owner only, and the settings page renders read-only for
     * everyone else, naming the owner. `null` for a dead local env whose
     * owner was erased (Art 17 cascades the sibling away).
     */
    ownerId: z.string().min(1).nullable(),
    /**
     * What the machine ADVERTISED in its last `hello` (`drive_env_local.capabilities`);
     * `null` until the first handshake. One of the three inputs to the
     * effective capability (`intersectCapabilities`), which the settings page
     * renders. Never a permission on its own.
     */
    capabilities: z.object({ shell: z.boolean(), pty: z.boolean(), fs: z.boolean(), checkpoint: z.boolean() }).nullable(),
    /**
     * STOP (GA wave 3): the owner paused this environment's grants. The
     * server refuses to sign while this is true (`paused`); the key, policy
     * and connection are untouched, and Resume reverses it. Owner-only to
     * change (`PATCH { paused }`).
     */
    paused: z.boolean(),
  }),
]);

/**
 * One row of a local environment's ACTIVITY — the server side of the grant
 * audit (`drive_env_grant_audit`, GA wave 3), as served to the machine's
 * owner. `summary` is the request as the server sent it, never output;
 * `verdict` is the table's closed vocabulary (`signed` = running now,
 * `completed`, `denied:<reason>`, `ask_pending:<challengeId>`,
 * `failed:<kind>`, `refused:<reason>`); `resultAt === null` with `signed` is
 * "running on the machine right now". The same shape rides the live
 * `env:activity` event, so a subscriber upserts by `id`.
 */
export const driveEnvActivityDtoSchema = z.object({
  id: z.string().min(1),
  envId: z.string().min(1),
  /** NULL on a refused row — the server never minted one. */
  grantId: z.string().min(1).nullable(),
  /** The acting user; NULL once erased. */
  userId: z.string().min(1).nullable(),
  sessionId: z.string().min(1),
  conversationId: z.string().min(1),
  op: z.enum(GRANT_OPS),
  summary: z.string(),
  verdict: z.string().min(1),
  exitCode: z.number().int().nullable(),
  challengeId: z.string().min(1).nullable(),
  approvalScope: z.string().min(1).nullable(),
  ts: isoTimestamp,
  resultAt: isoTimestamp.nullable(),
});
export type DriveEnvActivityDTO = z.infer<typeof driveEnvActivityDtoSchema>;

/** The live event a machine's OWNER receives for every audit row written or updated (their own sessions room). */
export const DRIVE_ENV_ACTIVITY_EVENT = 'env:activity';

/**
 * One durable approval as the server MIRRORS it (GA wave 3, leaf 5): what a
 * machine will run without asking, as the owner's click recorded it or — since
 * LEN-36 — as the machine itself reported it on reconnect. The
 * machine's own file is the authority for allow; this is the view, and the
 * `id` is what a revoke names. `driveId`/`envName`/`envLabel` ride the
 * account-level listing so a row can link to its drive settings page; they
 * are `null` on the env-scoped listing, where the caller already knows them.
 */
/**
 * The most approvals one listing returns (LEN-36), newest first: above what one computer can attest (200), so a
 * single environment's list never stops short of what its machine reports. The ACCOUNT listing spans every
 * computer an owner has and can reach it; the list says so when it is full.
 */
export const DRIVE_ENV_APPROVALS_LISTING_LIMIT = 500;

export const driveEnvApprovalDtoSchema = z.object({
  id: z.string().min(1),
  envId: z.string().min(1),
  driveId: z.string().min(1).nullable(),
  envName: z.string().min(1).nullable(),
  envLabel: z.string().min(1).nullable(),
  userId: z.string().min(1).nullable(),
  op: z.string().min(1),
  summary: z.string(),
  /** The owner's choice on the card. `once` is never durable and never mirrored. `chat` is the card's "remember for this chat" (LEN-3), tied to the daemon's epoch like `session`. */
  scope: z.enum(['chat', 'session', '30d', 'until_revoked']),
  /** `click`: answered in the chat. `computer`: found on the computer when it reconnected, with no record here (LEN-36) — made at its terminal prompt, a lost record, or one PageSpace never asked you about. */
  origin: z.enum(['click', 'computer']),
  createdAt: isoTimestamp,
  expiresAt: isoTimestamp.nullable(),
  /** The owner's decision; the machine may still hold it until `revokeAcknowledgedAt`. */
  revokedAt: isoTimestamp.nullable(),
  /** The machine's SIGNED ack — the only proof the approval is gone from the machine. */
  revokeAcknowledgedAt: isoTimestamp.nullable(),
  /** Revoked by the owner, not yet acknowledged by the machine: listed, flagged, may still be held there. */
  revokePending: z.boolean(),
});
export type DriveEnvApprovalDTO = z.infer<typeof driveEnvApprovalDtoSchema>;

export type DriveEnvDTO = z.infer<typeof driveEnvDtoSchema>;

/**
 * POST body for creating an environment. A name, and optionally a substrate
 * (defaults to `'sprite'`, so every existing client is unchanged). A local env
 * REQUIRES a machine label and takes an ACCESS LEVEL (LEN-7): omitted, the
 * computer starts at Ask me. PageSpace's signing allow-set is derived from the
 * level on the server — a client no longer sends an op list, and the local arm
 * is strict so a stale client that still does is refused (400) rather than
 * silently given a wider computer than it asked for.
 */
export const createDriveEnvRequestSchema = z
  .preprocess(
    // The discriminator's default: a body with no substrate is a Sprite request.
    (body) => (typeof body === 'object' && body !== null && !('substrate' in body) ? { ...body, substrate: 'sprite' } : body),
    z.discriminatedUnion('substrate', [
      z.object({ name: driveEnvNameSchema, substrate: z.literal('sprite'), label: driveEnvLabelSchema.optional(), serverPolicy: z.unknown().optional() }),
      z.object({ name: driveEnvNameSchema, substrate: z.literal('local'), label: driveEnvLabelSchema, accessLevel: driveEnvAccessLevelSchema.optional() }).strict(),
    ]),
  )
  .transform((value) => (value.substrate === 'local' ? value : { name: value.name, substrate: value.substrate }));

/** @public Public contract type for the local-environments epic (#2590). */
export type CreateDriveEnvRequest = z.infer<typeof createDriveEnvRequestSchema>;

/**
 * What a LOCAL create returns alongside the env, ONCE: the one-time enrollment
 * code the user carries to their machine (`pagespace env enroll <code>`), the
 * enrollment id the daemon will present, and when the code stops working. The
 * server keeps only the code's hash, so this is the only time the code exists
 * on the wire.
 */
export const localEnvEnrollmentIssueSchema = z.object({
  enrollmentId: z.string().min(1),
  code: z.string().min(1),
  expiresAt: isoTimestamp,
});

/**
 * PATCH body — exactly ONE of five fields, because each answers to its own
 * rule: `name` is the rename (drive owner or admin); `accessLevel` is the
 * OWNER-ONLY write of the computer's access level ([D-6]; LEN-11), from which
 * PageSpace's signing allow-set is derived; `agentExceptions` is the
 * OWNER-ONLY list of per-agent exceptions (LEN-13); `paused` is the OWNER-ONLY
 * Stop / Resume of its grants (GA wave 3); and `visibleToGlobalAssistant` is
 * the OWNER-ONLY choice of whether the owner's assistants may reach this
 * environment at all. A body carrying more than one could not be answered
 * with one status code without a partial write, so it is refused at the
 * boundary — and `serverPolicy` is no longer a field: a stale client that
 * still sends one is refused rather than obeyed.
 */
export const patchDriveEnvRequestSchema = z
  .object({
    name: driveEnvNameSchema.optional(),
    accessLevel: driveEnvAccessLevelSchema.optional(),
    // The refined list: an assistant may be named at most once (LEN-13).
    agentExceptions: agentExceptionsSchema.optional(),
    paused: z.boolean().optional(),
    visibleToGlobalAssistant: z.boolean().optional(),
  })
  .strict()
  .refine((body) => [body.name, body.accessLevel, body.agentExceptions, body.paused, body.visibleToGlobalAssistant].filter((field) => field !== undefined).length === 1, { message: 'Exactly one of name, accessLevel, agentExceptions, paused or visibleToGlobalAssistant is required' });

export type PatchDriveEnvRequest = z.infer<typeof patchDriveEnvRequestSchema>;

export const ASSISTANT_DEFAULT_UNAVAILABLE = 'assistant_default_unavailable';
export const ASSISTANT_DEFAULT_UNAVAILABLE_MESSAGE = 'Your default environment is unavailable. Retry when it is ready, or choose Home for this session.';

export interface AssistantEnvironmentSettingsRow {
  env: z.infer<typeof driveEnvDtoSchema>;
  driveName: string | null;
  canManageDrive: boolean;
  selectable: boolean;
  revoked: boolean;
}

export interface AssistantEnvironmentSettings {
  defaultEnvironmentId: string | null;
  homeDriveId: string;
  homeAvailable: boolean;
  localEnabled: boolean;
  environments: AssistantEnvironmentSettingsRow[];
}

export function isAssistantDefaultUnavailable(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'reason' in value && value.reason === ASSISTANT_DEFAULT_UNAVAILABLE;
}

export const assistantEnvironmentRecoverySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('conversation'), conversationId: z.cuid2() }),
  z.object({
    kind: z.literal('worker_workspace'),
    driveId: z.cuid2().nullable(),
    agentPageId: z.cuid2().nullable(),
    name: z.string().min(1).max(128),
  }),
]);

export type AssistantEnvironmentRecovery = z.infer<typeof assistantEnvironmentRecoverySchema>;

/** An environment this conversation may be moved to, as the assistant is told of it when its own is unavailable. */
export interface ReachableEnvironment {
  readonly id: string;
  readonly label: string;
  readonly substrate: 'sprite' | 'local';
}

export interface AssistantDefaultRecoveryMetadata {
  reason: typeof ASSISTANT_DEFAULT_UNAVAILABLE;
  recovery: AssistantEnvironmentRecovery;
}

/** What a tool's error adds when the conversation's own environment is unavailable. */
export interface UnavailableEnvironmentDetails {
  reason?: string;
  /** Only with `ASSISTANT_DEFAULT_UNAVAILABLE`: what the person can press in the chat. */
  recovery?: AssistantEnvironmentRecovery;
  reachableEnvironments?: readonly ReachableEnvironment[];
  /** The machine that is unavailable, where it may be named. */
  environment?: { id: string; label: string };
}
