/**
 * Preview ACCESS — the one gather both halves of the proxy run.
 *
 * The web tier (HTTP) and the realtime tier (WebSocket upgrades) both have to
 * answer, for a (holder, user) pair on every request: may this user reach
 * this holder's preview, which sprite is it, what state is the preview in,
 * would forwarding wake the sprite, and may this user wake it? This module
 * gathers those facts through injected IO and hands them to the pure
 * deciders — `decideAgentSessionAccess` for a session holder (the SAME
 * decider the session API routes and the shell bridge enforce),
 * `describeServiceState` for the preview, `decidePreviewForward` for the
 * verdict. It contains no rule of its own; every `if` below turns a missing
 * row into a refusal or sequences a read after the read it depends on.
 *
 * ORDER, again, is the security property (see `preview-forward-gate.ts`):
 * authorization is decided from DATABASE rows only, before any control-plane
 * read; a refused user never causes a `getSprite`, let alone a wake. The
 * wake gate (`canRunCode` on the holder's PAYER, the same posture a session
 * ensure applies) is consulted only when the forward decision asks for it; on a
 * machine that is already running it asks the payer check instead.
 *
 * NEVER PROBE TO RENDER: the preview's state is folded from the row and a
 * control-plane service read (`services.get`) with `listeners: null` —
 * exactly what the core's docblock prescribes for a status render that holds
 * no `ports/watch` snapshot. The one thing this module asks the sprite for is
 * its URL and power state, both control-plane reads (`urlInfo`, `powerState`).
 */

import {
  decideAgentSessionAccess,
  type DriveMembership,
} from '../../../agent-workspaces/decide-workspace-access';
import type { CanRunCodeResult } from '../can-run-code';
import type { SandboxHandle } from '../sandbox-host';
import { resolveLiveSandboxId } from '../../agent-workspaces/workspace-status';
import { describeServiceState, type DevPreviewHolderRef } from './dev-preview-core';
import type { DevPreviewStore } from './dev-preview-store';
import { decidePreviewForward, type PreviewAuthz, type PreviewForwardDecision } from './preview-forward-gate';
import { PREVIEW_RELAY_SERVICE_NAME } from './preview-relay';
import { isRoutableSpriteUrl } from './preview-proxy-policy';
import { closesForCredits, mayRunCodeButForCredits, unfundedPreviewMessage } from './preview-payer-gate';
import type { ActivityFunding } from '../activity/activity-meter';
import type { MachineActivityPlace } from '../activity/activity-core';
import type { AccessActor } from '../../../permissions/access-actor';

/** The session row slice the access gather reads. */
export interface PreviewSessionRow {
  id: string;
  ownerId: string;
  driveId: string | null;
  envId: string | null;
  sandboxId: string | null;
  spriteTornDownAt: Date | null;
  endedAt: Date | null;
}

/** The env row slice the access gather reads. */
export interface PreviewEnvRow {
  id: string;
  driveId: string;
  substrate: 'sprite' | 'local';
  sandboxId: string | null;
  spriteTornDownAt: Date | null;
}

/** Whose compute a wake spends, and in which env: what `canRunCode` decides on (a Free payer's Home env may wake). */
export interface PreviewWakeSubject {
  driveId: string | null;
  ownerId: string;
  envId: string | null;
}

export interface PreviewAccessDeps {
  findSession(workspaceId: string): Promise<PreviewSessionRow | null>;
  findEnv(envId: string): Promise<PreviewEnvRow | null>;
  /** The requester's relationship to the DRIVE — the same resolver the session surface uses. */
  resolveDriveMembership(input: { actor: AccessActor; driveId: string }): Promise<DriveMembership>;
  /** The drive's payer, for the wake gate; null when the drive is gone (fail closed). */
  resolveDrivePayer(driveId: string): Promise<{ payerId: string } | null>;
  /** The centralized code-execution gate — consulted ONLY when a forward would be a wake. */
  canRunCode(input: { actor: AccessActor } & PreviewWakeSubject): Promise<CanRunCodeResult>;
  /** May the payer still run compute? Asked of a RUNNING machine on every forward, so bind it through `createPreviewPayerGate`. */
  canPayerRunCode(subject: PreviewWakeSubject): Promise<CanRunCodeResult>;
  /** Hold the payer's credits for the machine time this preview uses, or renew the hold (`ActivityMeter.fund`). */
  fundPreview(place: MachineActivityPlace): Promise<ActivityFunding>;
  /**
   * Is the PageSpace session that minted this preview's cookie still usable?
   * The preview origin holds a signed cookie naming the session, never the
   * session's token, so this is the only way revocation can reach it.
   */
  loadSessionActor(input: { sessionId: string; userId: string }): Promise<AccessActor | null>;
  /** A control-plane attach to the holder's sprite; null when the platform no longer has it. Must not wake. */
  attach(sandboxId: string): Promise<SandboxHandle | null>;
  previewStore: DevPreviewStore;
  featureEnabled(): boolean;
  now(): Date;
}

export type PreviewAuthorization =
  | {
      allowed: true;
      /** The drive the holder lives in (null only for a global-assistant session). */
      driveId: string | null;
      /** Who pays for a wake — the input `canRunCode` needs. */
      wakeSubject: PreviewWakeSubject;
      /** The holder's LIVE sprite name, or null when it has none right now. */
      sandboxId: string | null;
    }
  | { allowed: false; reason: string };

/**
 * May `userId` reach `holder`'s preview at all? Database facts only — the
 * same facts, through the same deciders, as the session routes and the env
 * routes. Never touches the control plane.
 */
export async function authorizePreviewHolder({
  holder,
  actor,
  deps,
}: {
  holder: DevPreviewHolderRef;
  actor: AccessActor;
  deps: Pick<PreviewAccessDeps, 'findSession' | 'findEnv' | 'resolveDriveMembership' | 'resolveDrivePayer'>;
}): Promise<PreviewAuthorization> {
  if (holder.kind === 'workspace') {
    const session = await deps.findSession(holder.id);
    if (!session) return { allowed: false, reason: 'session_not_found' };
    const driveMembership =
      session.driveId === null ? null : await deps.resolveDriveMembership({ actor, driveId: session.driveId });
    const decision = decideAgentSessionAccess({ requesterId: actor.userId, session, driveMembership });
    if (!decision.allowed) return decision;
    // An ENDED session may not show a preview, and for an env-bound one that
    // has to be said: ending it kills nothing in the environment, so the
    // pointer below would still resolve (`resolveSessionSandboxHandle` draws
    // the same line for the file routes).
    if (session.endedAt !== null) return { allowed: false, reason: 'session_ended' };
    const env = session.envId === null ? null : await deps.findEnv(session.envId);
    if (session.envId !== null && env === null) return { allowed: false, reason: 'env_not_found' };
    // The wake is billed to the session's payer: the drive owner, or the
    // session owner for a global-assistant session — `canRunCode` resolves
    // that from (driveId, ownerId) exactly as a session ensure does.
    return {
      allowed: true,
      driveId: session.driveId,
      wakeSubject: { driveId: session.driveId, ownerId: session.ownerId, envId: session.envId },
      sandboxId: resolveLiveSandboxId(session, env),
    };
  }

  const env = await deps.findEnv(holder.id);
  if (!env) return { allowed: false, reason: 'env_not_found' };
  // A local env holds no sprite (CHECK-enforced); there is nothing to proxy.
  if (env.substrate !== 'sprite') return { allowed: false, reason: 'env_not_sprite' };
  const membership = await deps.resolveDriveMembership({ actor, driveId: env.driveId });
  // Any accepted member of the drive may VIEW an env's preview — the same bar
  // as the env routes' `isPrincipalDriveMember` GET gate. Spending the drive's
  // compute (a wake) is the stricter, separate question the wake gate asks.
  if (membership === 'none') return { allowed: false, reason: 'drive_access_denied' };
  const payer = await deps.resolveDrivePayer(env.driveId);
  if (!payer) return { allowed: false, reason: 'drive_not_found' };
  return {
    allowed: true,
    driveId: env.driveId,
    wakeSubject: { driveId: env.driveId, ownerId: payer.payerId, envId: env.id },
    sandboxId: env.spriteTornDownAt === null ? env.sandboxId : null,
  };
}

/** The machine an authorized holder's preview keeps busy, for the credit hold and the time record. */
export const previewActivityPlace = (
  holder: DevPreviewHolderRef,
  { wakeSubject }: Extract<PreviewAuthorization, { allowed: true }>,
  machine: string,
): MachineActivityPlace => ({ machine, ...wakeSubject, workspaceId: holder.kind === 'workspace' ? holder.id : null });

/** The words for a preview closed over credits, for this person: `canRunCode` decides whether they are told why. */
export async function closedForCreditsMessage({ funding, actor, wakeSubject, canRunCode }: {
  funding: Extract<ActivityFunding, { ok: false }>;
  actor: AccessActor;
  wakeSubject: PreviewWakeSubject;
  canRunCode: PreviewAccessDeps['canRunCode'];
}): Promise<string | null> {
  return closesForCredits(funding) ? unfundedPreviewMessage(funding.reason, mayRunCodeButForCredits(await canRunCode({ actor, ...wakeSubject }))) : null;
}

export type PreviewTarget =
  | {
      decision: Extract<PreviewForwardDecision, { kind: 'forward' }>;
      authorization: Extract<PreviewAuthorization, { allowed: true }>;
      /** The sprite's URL from the control plane — the ONLY source of the upstream host. */
      spriteUrl: string;
      handle: SandboxHandle;
      /** What to record while this forward is open, and to renew the hold for. */
      activity: MachineActivityPlace;
    }
  | {
      decision: Extract<PreviewForwardDecision, { kind: 'refuse' }>;
      authorization: PreviewAuthorization;
    };

/**
 * The whole gather for one request: authorize → attach (control plane) →
 * fold state → decide, consulting the wake gate only if asked. The returned
 * `decision` is never `needs-wake-gate` or `needs-payer-check`; that loop is
 * closed here.
 */
export async function resolvePreviewTarget({
  holder,
  userId,
  sessionId,
  deps,
}: {
  holder: DevPreviewHolderRef;
  userId: string;
  /**
   * The session that minted the cookie this request carries. REQUIRED, so
   * neither tier can forget to pass it and still compile — this function is
   * the one place both proxy entry points funnel through, which is why the
   * check lives here rather than in each of them.
   */
  sessionId: string;
  deps: PreviewAccessDeps;
}): Promise<PreviewTarget> {
  const featureEnabled = deps.featureEnabled();
  // A dark deployment answers first and asks nothing of anyone: no session
  // query, no row read. `decidePreviewForward` owns the copy and the status
  // so the two proxy tiers cannot drift from the gate.
  if (!featureEnabled) {
    const authorization: PreviewAuthorization = { allowed: false, reason: 'feature-disabled' };
    const decision = decidePreviewForward({ featureEnabled, authz: authorization, state: null, power: null, wakeAuthorization: 'not-consulted', payerAuthorization: 'not-consulted' });
    return { decision: decision as Extract<PreviewForwardDecision, { kind: 'refuse' }>, authorization };
  }

  // THE SESSION MUST STILL BE USABLE, and this is checked BEFORE the holder is
  // even looked up — the preview cookie names a session, never carries its
  // token, so this is the only path revocation has to a live preview. Placing
  // it here preserves this module's order property in its strongest form: a
  // request from a killed session causes no holder read, no `getSprite` and
  // certainly no wake. Signing out, revoking a device, or a `tokenVersion`
  // bump therefore cuts the preview on its very next request rather than
  // whenever the cookie happens to expire. Opaque refusal, like every other
  // denial in this family.
  // The session's ceremony evidence rides along: the drive's org sign-in policy is asked of THIS credential.
  const actor = await deps.loadSessionActor({ sessionId, userId });
  if (!actor) {
    return {
      decision: { kind: 'refuse', reason: 'not-authorized', status: 404, message: 'Not found', detail: 'session_revoked' },
      authorization: { allowed: false, reason: 'session_revoked' },
    };
  }

  const authorization = await authorizePreviewHolder({ holder, actor, deps });
  const authz: PreviewAuthz = authorization.allowed ? { allowed: true } : authorization;
  if (!authorization.allowed) return { decision: { kind: 'refuse', reason: 'not-authorized', status: 404, message: 'Not found', detail: authorization.reason }, authorization };

  const handle = authorization.sandboxId === null ? null : await deps.attach(authorization.sandboxId);
  if (handle === null) {
    return { decision: decidePreviewForward({ featureEnabled, authz, state: null, power: null, wakeAuthorization: 'not-consulted', payerAuthorization: 'not-consulted' }) as Extract<PreviewForwardDecision, { kind: 'refuse' }>, authorization };
  }

  // A substrate with no preview surface is refused BEFORE the gather below:
  // three of those four calls would reject with `LocalEnvUnsupportedError`,
  // and `Promise.all` would surface whichever lost the race as an unhandled
  // fault rather than as an answer this function is allowed to give.
  // `=== false` — see `workspace-shells.ts`'s `killShellProcess` for why only a
  // DECLARED absence refuses here.
  if (handle.capabilities?.preview === false) {
    return {
      decision: {
        kind: 'refuse',
        reason: 'preview-unsupported',
        status: 409,
        message: 'This environment does not support dev previews.',
        detail: 'substrate_has_no_preview_surface',
      },
      authorization,
    };
  }

  const [row, relay, power, urlInfo] = await Promise.all([
    deps.previewStore.findByHolder(holder),
    handle.services.get(PREVIEW_RELAY_SERVICE_NAME),
    handle.powerState(),
    handle.urlInfo(),
  ]);
  // The URL the control plane hands back decides routability here (the
  // status gather judges it from the name); an unroutable one reads as
  // `down`/`sprite-url-unresolvable`, which the gate refuses BEFORE the wake
  // gate is consulted — nothing about it is transient or wakeable.
  const state = describeServiceState({ liveInstanceId: handle.spriteInstanceId, row, relay, listeners: null, urlRoutable: isRoutableSpriteUrl(urlInfo.url) });

  const asked = { featureEnabled, authz, state, power, wakeAuthorization: 'not-consulted', payerAuthorization: 'not-consulted' } as const;
  let decision = decidePreviewForward(asked);
  if (decision.kind === 'needs-wake-gate') {
    decision = decidePreviewForward({ ...asked, wakeAuthorization: await deps.canRunCode({ actor, ...authorization.wakeSubject }) });
  } else if (decision.kind === 'needs-payer-check') {
    decision = decidePreviewForward({ ...asked, payerAuthorization: await deps.canPayerRunCode(authorization.wakeSubject) });
  }
  if (decision.kind !== 'forward') {
    return { decision: decision as Extract<PreviewForwardDecision, { kind: 'refuse' }>, authorization };
  }
  if (urlInfo.url === null) {
    return { decision: { kind: 'refuse', reason: 'preview-down', status: 502, message: 'The sandbox reports no inbound URL.' }, authorization };
  }
  // The sprite URL must be org-token-only. `'unknown'` is not proven private
  // and `'public'` is a state v1 never sets; either way, refusing to forward
  // is safer than proxying to a URL whose auth posture we cannot vouch for.
  if (urlInfo.auth !== 'sprite') {
    return { decision: { kind: 'refuse', reason: 'preview-down', status: 502, message: 'The sandbox URL is not in the expected private mode.' }, authorization };
  }
  // Last, once nothing else can refuse: from here the machine's time is the payer's to cover.
  const activity = previewActivityPlace(holder, authorization, handle.sandboxId);
  const funding = await deps.fundPreview(activity);
  const closed = funding.ok ? null : await closedForCreditsMessage({ funding, actor, wakeSubject: authorization.wakeSubject, canRunCode: deps.canRunCode });
  if (closed !== null && !funding.ok) {
    return { decision: { kind: 'refuse', reason: 'payer-ineligible', status: 403, message: closed, detail: funding.reason }, authorization };
  }
  return { decision, authorization, spriteUrl: urlInfo.url, handle, activity };
}
