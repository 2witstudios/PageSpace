/**
 * Shell access — the re-keyed successor to `agent-terminal-access.ts`, split
 * into the same two jobs:
 *
 *   (a) DECIDING whether the user may attach — resolved shell row → owning
 *       session → the ONE pure session access decision
 *       (`decideAgentSessionAccess`, via the injected `checkSessionAccess`
 *       seam that wraps `checkAgentSessionAccess` from packages/lib). No
 *       access branch is re-implemented here: web routes and this bridge
 *       cannot diverge because they call the same function.
 *   (b) RESOLVING the Sprite for a fresh PTY — the `resolveSandbox` thunk,
 *       which only runs once the access decision has already allowed, and
 *       which provisions through the SHARED `ensureAgentSessionSandbox`
 *       (injected — NEVER a realtime-local provisioner, or web and realtime
 *       would CAS-fight over one session's Sprite pointer).
 *
 * The split matters for the same reason it always did: deciding authorization
 * never touches, resolves or wakes a Sprite, so the 60s re-auth tick can
 * re-check a live session's authorization with DB reads alone — and a reattach
 * inside the 30-min detached grace is served on the strength of the access
 * verdict alone, because the sprite half is handed back UNCALLED.
 *
 * What the predecessor had that this does not: the `not_a_pty_agent` gates
 * (every shell is a PTY by construction — the chat-surface agent type has no
 * successor), the scope-row existence checks (a shell has exactly one row, and
 * its existence IS the address check), and the machine/drive/edit-access gate
 * chain (replaced wholesale by the session access decision).
 */

import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { parseLocalEnvSandboxId } from '@pagespace/lib/services/sandbox/sandbox-host';
import { resolveShellLaunchSpec } from '@pagespace/lib/services/agent-workspaces/shell-types';
import type { AgentSessionAccessSubject } from '@pagespace/lib/agent-workspaces/decide-workspace-access';
import type { ShellDTO } from '@pagespace/lib/agent-workspaces/shells-contract';
import type { SpriteInstanceLike } from '@pagespace/lib/services/sandbox/sandbox-client/sprites';
import type { SubscriptionTier } from '@pagespace/lib/services/subscription-utils';
import { isMachineFundingRefusal } from '@pagespace/lib/billing/machine-funding';
import { computeChargeTier, type ComputeCharge } from '@pagespace/lib/billing/compute-charge';
import type { ShellCheckAuthFn } from './shell-handler';

/**
 * The injected session-access seam. The wiring backs this with
 * `checkAgentSessionAccess` (packages/lib) and hands back the session subject
 * it already read on allow, so the billing/tenant derivation below never
 * re-reads the row the decision was made over.
 */
export type ShellSessionAccessResult =
  /** `envId`: the environment the session is bound to, or null for a session that is its own machine. */
  | { allowed: true; session: AgentSessionAccessSubject; envId: string | null }
  | { allowed: false; reason: string };

export interface ShellCheckAuthDeps {
  /**
   * DB-only shell row lookup (`resolveSessionShellById`) — resolves the wire
   * address to its row, cwd (always the sandbox home) and last-known Sprite
   * exec-session id. Touches NO Sprite. Part of the ACCESS half deliberately:
   * the 60s re-auth tick is the only thing that will notice a shell row
   * deleted out from under a live PTY, and it must afford this check.
   */
  resolveShell: (shellId: string) => Promise<
    | { ok: true; shell: ShellDTO; cwd: string; spriteExecId: string | null }
    | { ok: false; reason: 'not_found' }
  >;
  /** The ONE session access decision — `checkAgentSessionAccess` wired with real IO. DB-only, never wakes a Sprite. */
  checkSessionAccess: (input: { requester: AccessActor; workspaceId: string }) => Promise<ShellSessionAccessResult>;
  /**
   * [D-6] for a session bound to an environment: when that environment is a
   * LOCAL one (the owner's own computer), only its owner may hold a terminal
   * there — the same `gateLocalEnvForRequester` the web tier runs at bind and
   * at every terminal open. Run in the ACCESS half, so a warm reattach and the
   * 60s re-auth tick enforce it too: without it a drive member allowed to run
   * code could attach to the owner's already-open terminal and type into their
   * computer, because only a fresh open reaches the web gate. A cloud
   * environment answers `ok` (its access is the session decision above).
   */
  gateLocalEnv: (input: { requester: AccessActor; envId: string }) => Promise<{ ok: true } | { ok: false; reason: string }>;
  /**
   * Who pays for this session's runtime, and which drive an audit row lands
   * under. Payer = the session's own DRIVE's payer (`resolveSessionPayer`),
   * falling back to the session's own owner when there is no drive (a
   * global-assistant session) or the drive has vanished. An org drive's payer
   * is the org (WAL-9): the charge is its POOL wallet, recorded under and capped
   * against `actorId` — the person connecting, who is the one running compute —
   * never the session's owner (a drive session is shared with drive members).
   */
  resolvePayer: (session: AgentSessionAccessSubject, actorId: string) => Promise<{ charge: ComputeCharge; driveId: string | null } | null>;
  /** A user row's tier + email, or undefined when the row is missing. Called for the requester (audit email) and, when different, the payer (slot-eligibility tier). */
  getUser: (userId: string) => Promise<{ subscriptionTier: string | null; email: string | null } | undefined>;
  /** SEAT-9 / WAL-8: whether an org is lapsed — an org charge then confers no tier, so no slot (review #2761). */
  isOrgLapsed: (orgId: string) => Promise<boolean>;
  resolveActorEmail: (email: string | null | undefined) => Promise<string>;
  /** The session's env when the payer's plan covers only their Home env and this is it (`services/drive-envs/home-env.ts`). */
  resolveHomeEnvId: (run: { tier: SubscriptionTier; envId: string | null; driveId: string | null }) => Promise<string | undefined>;
  acquireSlot: (args: { userId: string; tier: SubscriptionTier; homeEnv: boolean }) => boolean;
  releaseSlot: (userId: string) => void;
  /**
   * The SHARED provisioning path — `ensureAgentSessionSandbox` from
   * `packages/lib/src/services/agent-workspaces/agent-workspace-sprite.ts`, wired
   * with real deps by the caller. One code path with the web tier, so the CAS
   * inside it actually serializes concurrent provisioners.
   */
  ensureSessionSandbox: (input: { workspaceId: string; actor: AccessActor }) => Promise<
    | { ok: true; sandboxId: string }
    | { ok: false; reason: string }
  >;
  /** Read the resolved Sprite handle — called exactly once, on the cold path only. */
  getSprite: (sandboxId: string) => Promise<SpriteInstanceLike>;
  writeAudit: (input: { userId: string; actorEmail: string; driveId: string | null; command: string }) => void;
  buildSessionKey: (args: { shellId: string }) => string;
  logDenied: (reason: string, context: Record<string, unknown>) => void;
  logSandboxLookupFailed: (context: Record<string, unknown>) => void;
}

/**
 * Compose the two halves into the `ShellCheckAuthFn` the realtime PTY bridge
 * consumes. The access half (shell row → session access decision) runs first
 * and touches no Sprite; the sprite half is handed back UNCALLED, as a
 * `resolveSandbox` thunk.
 *
 * Returning the sprite half lazily (rather than awaiting it here) is what lets
 * `onConnect` reattach a live in-memory session — a tab-back inside the 30-min
 * detached grace — on the strength of the access verdict alone: it simply
 * never calls the thunk, so no Sprite is resolved or woken and no audit row is
 * written for a session that already exists. Only the cold, create path calls
 * it.
 */
export function buildShellCheckAuth(deps: ShellCheckAuthDeps): ShellCheckAuthFn {
  return async ({ actor, shellId }) => {
    const { userId } = actor;
    // The row IS the address: an unresolvable shellId has nothing to authorize
    // against, so the lookup comes first. It leaks nothing a denial would not —
    // the id is an unguessable cuid, and the session decision downstream keeps
    // 404-vs-403 distinguishable exactly as the web routes do.
    const resolved = await deps.resolveShell(shellId);
    if (!resolved.ok) {
      deps.logDenied(resolved.reason, { userId, shellId });
      return { ok: false, reason: resolved.reason };
    }
    const { shell, cwd, spriteExecId } = resolved;

    // THE access decision — the same pure `decideAgentSessionAccess` verdict
    // the web API routes enforce, reached through the same IO wrapper. Nothing
    // here weighs the facts; it only carries the verdict.
    const access = await deps.checkSessionAccess({ requester: actor, workspaceId: shell.workspaceId });
    if (!access.allowed) {
      deps.logDenied(access.reason, { userId, shellId, workspaceId: shell.workspaceId });
      return { ok: false, reason: access.reason };
    }
    if (access.envId !== null) {
      const local = await deps.gateLocalEnv({ requester: actor, envId: access.envId });
      if (!local.ok) {
        deps.logDenied(local.reason, { userId, shellId, workspaceId: shell.workspaceId, envId: access.envId });
        return { ok: false, reason: local.reason };
      }
    }

    // WAL-9: an org drive's session charges the org pool. Whether the pool can pay is the
    // billing gate's hold at PTY start, which refuses a missing, paused or empty pool by name.
    // A drive session whose drive cannot be resolved has no payer (WAL-9): refused, never billed
    // to the session's owner.
    const payer = await deps.resolvePayer(access.session, userId);
    if (payer === null) {
      deps.logDenied('payer_unresolved', { userId, shellId, workspaceId: shell.workspaceId });
      return { ok: false, reason: 'payer_unresolved' };
    }
    const { charge, driveId } = payer;

    // Decrypt the actor email BEFORE anything is reserved (a decrypt throw here
    // must not leak a reserved slot — same ordering the predecessor had).
    const userRow = await deps.getUser(userId);
    // The slot-eligibility tier is the PAYER's, not the requester's (review
    // #2326): `acquireSlot` refuses free-tier outside Home (`isSandboxAvailable`)
    // and caps by tier, and a free-tier collaborator opening a shell in a
    // Pro-owned drive runs on the drive owner's plan. The slot itself is
    // still counted against the REQUESTER (`userId`), keeping per-actor
    // concurrency accounting separate from payer-based entitlement.
    // An org charge runs on the org's tier (SEAT-8), whatever the lead's or requester's plan.
    const payerRow = charge.kind === 'org' || charge.userId === userId ? userRow : await deps.getUser(charge.userId);
    const orgLapsed = charge.kind === 'org' ? await deps.isOrgLapsed(charge.orgId) : false;
    const tier = computeChargeTier(charge, (payerRow?.subscriptionTier ?? 'free') as SubscriptionTier, orgLapsed);
    const homeEnv = (await deps.resolveHomeEnvId({ tier, envId: access.envId, driveId: access.session.driveId })) !== undefined;
    const actorEmail = await deps.resolveActorEmail(userRow?.email);

    return {
      ok: true,
      // Derived from the shellId alone — no Sprite needed, which is precisely
      // what lets the caller look up a live session before deciding whether
      // any sandbox work is warranted at all.
      sessionKey: deps.buildSessionKey({ shellId }),
      charge,
      ownerId: access.session.ownerId,
      actorId: userId,
      /** Billing attribution scope: the session's drive, or null for an owner-attributed global-assistant session. A session is not page-anchored, so there is no pageId to attribute. */
      driveId: access.session.driveId,

      /**
       * Reserve the concurrency slot and resolve the Sprite for a FRESH PTY —
       * called ONLY on the create path. Owns slot release on its own failure
       * paths: a deny releases and logs before returning; a REJECT releases
       * before the rejection propagates, so a transient failure can never
       * permanently consume the user's concurrency capacity. On success the
       * slot stays reserved and the caller owns it via `releaseSlot`.
       *
       * The audit row is written HERE rather than in the access half, because
       * it records a session actually being launched — a reattach to an
       * already running PTY launches nothing and must not write one.
       */
      resolveSandbox: async () => {
        // The final gate, enforced at the only point a slot is genuinely
        // needed. Nothing to release on failure — acquireSlot reserved nothing.
        if (!deps.acquireSlot({ userId, tier, homeEnv })) {
          deps.logDenied('concurrency_limit', { userId, shellId });
          return { ok: false, reason: 'concurrency_limit' };
        }
        const releaseSlot = () => deps.releaseSlot(userId);

        // The ONE shared provisioning path. If the session has no sandbox this
        // creates it; if it has one this resumes/adopts it — every branch of
        // that verdict lives in `plan-workspace-lifecycle.ts`, not here.
        let ensured: Awaited<ReturnType<ShellCheckAuthDeps['ensureSessionSandbox']>>;
        try {
          ensured = await deps.ensureSessionSandbox({ workspaceId: shell.workspaceId, actor });
        } catch (error) {
          releaseSlot();
          throw error;
        }
        if (!ensured.ok) {
          releaseSlot();
          deps.logDenied(ensured.reason, { userId, shellId, workspaceId: shell.workspaceId });
          return { ok: false, reason: ensured.reason };
        }

        const spec = resolveShellLaunchSpec(shell.agentType);

        // A LOCAL environment (M2): the shell runs on the owner's own machine,
        // reached through the web instance that holds its bridge socket — there
        // is no Sprite to look up. Everything else here (the slot, the audit)
        // is the same as for a cloud shell.
        const localEnvId = parseLocalEnvSandboxId(ensured.sandboxId);
        if (localEnvId !== null) {
          deps.writeAudit({ userId, actorEmail, driveId, command: shell.command ?? spec.command });
          return {
            ok: true,
            backend: 'local',
            envId: localEnvId,
            shellId: shell.shellId,
            workspaceId: shell.workspaceId,
            sandboxId: ensured.sandboxId,
            cwd,
            command: spec.command,
            args: spec.args,
            commandOverride: shell.command,
            releaseSlot,
          };
        }

        let sprite: SpriteInstanceLike;
        try {
          sprite = await deps.getSprite(ensured.sandboxId);
        } catch {
          releaseSlot();
          deps.logSandboxLookupFailed({ userId, sandboxId: ensured.sandboxId });
          return { ok: false, reason: 'provision_failed', sandboxId: ensured.sandboxId };
        }

        deps.writeAudit({
          userId,
          actorEmail,
          driveId,
          command: shell.command ?? spec.command,
        });

        return {
          ok: true,
          shellId: shell.shellId,
          workspaceId: shell.workspaceId,
          sandboxId: ensured.sandboxId,
          cwd,
          sprite,
          command: spec.command,
          args: spec.args,
          commandOverride: shell.command,
          spriteExecId,
          releaseSlot,
        };
      },
    };
  };
}

/** Who pays and why they can't is something a person can act on, so a funding refusal is named ahead of the generic denial. */
export function shellSandboxFailureReason(failure: { reason: string; denial?: string; detail?: string }): string {
  return isMachineFundingRefusal(failure.detail) ? failure.detail : failure.denial ?? failure.reason;
}

/** A local-env gate refusal, in the vocabulary `connectFailureMessage` turns into a sentence the person can act on. */
export function localShellRefusal(refusal: string): string {
  switch (refusal) {
    case 'bind_policy':
      return 'local_owner_only';
    case 'revoked':
      return 'local_revoked';
    case 'code_exec_denied':
      return 'code_execution_denied';
    case 'flag_disabled':
    case 'no_server_ops':
      return 'local_not_allowed';
    default:
      return 'local_refused';
  }
}
