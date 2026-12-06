/**
 * One drive environment — `/api/drives/[driveId]/envs/[envId]`.
 *
 * GET    → { env }                          — any accepted member of the drive
 * PATCH  { name } → { env }                 — drive OWNER or ADMIN
 * PATCH  { accessLevel } → { env, accessLevel, machine } — the ENV OWNER only (D-6; LEN-7, LEN-8)
 * PATCH  { agentExceptions } → { env, agentExceptions } — the ENV OWNER only (D-6; LEN-13)
 * PATCH  { paused } → { env, paused }       — the ENV OWNER only (D-6; Stop / Resume, GA wave 3)
 * PATCH  { visibleToGlobalAssistant } → { env, visibleToGlobalAssistant } — the ENV OWNER only (D-6)
 * DELETE ?force=true → { deleted }          — drive OWNER or ADMIN
 *
 * **`visibleToGlobalAssistant` is visibility, never authority.** It decides
 * whether the global assistant — the one agent whose context spans every drive
 * the person belongs to — may SEE and therefore address this environment. It
 * grants nothing: who may drive a local machine is still its enrolling owner
 * alone, so the toggle is the owner's too, by `drive_env_local.ownerId` and
 * never by a drive role. Default off; absence is never a grant.
 *
 * **Five PATCH fields, five rules, one per request.** A rename is drive
 * administration, so it keeps the owner-or-admin gate. `accessLevel` — the one
 * setting for what an agent may do on a LOCAL computer (LEN-7; it replaced the
 * per-operation `serverPolicy`, which is now derived from the level and
 * enforced at signing) — belongs to the human who enrolled the machine and to
 * nobody else: the check is against `drive_env_local.ownerId`, never a drive
 * role, and a drive admin who did not enrol it is refused 403 naming the owner
 * ([D-6]). The store write is a compare-and-set on `(envId, ownerId, revokedAt
 * IS NULL)`. On success the level is delivered to the machine as a signed
 * update and the answer is honest about its reach, exactly as a pause is: 200
 * when the machine signed for it, 202 when it went out unacknowledged or this
 * replica holds no socket (the holder delivers on its next heartbeat).
 *
 * **The access level and the per-agent exceptions take a signed-in SESSION
 * only.** They are the two settings that decide what runs on a person's
 * computer with no further click, so a bearer token is refused 403 on those
 * two branches before any row is read — its owner's own MCP token included,
 * because a token is a client acting for a user and not the person at the
 * keyboard, and a bearer request passes none of the origin and CSRF checks a
 * session does. The other PATCH fields are unchanged.
 *
 * **`driveId` is checked against the row, not trusted from the path.** An env's
 * id is globally unique, so a member of drive A could otherwise reach drive B's
 * env by nesting its id under a drive they do belong to. The mismatch answers
 * 404 rather than 403: telling a stranger that an id exists elsewhere is itself
 * the leak.
 *
 * **DELETE on a LOCAL env revokes the machine first** (Local Environments epic,
 * Codex C4): `revokedAt` stamped, every `env:bridge` session for the env
 * revoked, the daemon sent a signed `revoke` frame and closed 1008 — then the
 * row is deleted as for any env. Owner/admin only, through the same
 * centralized check as every other DELETE here; the revoke's three legs are
 * audited on the drive with `operation: 'revoke'`.
 *
 * **DELETE is the destructive verb.** It refuses while sessions are live inside
 * the env (409) unless `?force=true`, because deleting the row CASCADES those
 * sessions away — see `deleteDriveEnv`, which owns the ordering: guard → delete
 * the row → kill the machine, in that order and for that reason. The kill comes
 * LAST so that a refusal cannot leave a destroyed filesystem behind, and it is
 * therefore best-effort: a kill that fails or stalls does NOT abort the delete
 * and does not fail this request. The environment is gone; the reclaim outbox
 * finishes stopping the machine. `spriteTornDown` in the response says whether
 * this request also managed that, which is why it is reported rather than
 * assumed — there is deliberately no 503 arm.
 */

import { NextResponse } from 'next/server';
import {
  authenticateRequestWithOptions,
  isAuthError,
  isSessionAuthResult,
  checkMCPDriveScope,
  isPrincipalDriveMember,
  isPrincipalDriveOwnerOrAdmin,
  type AuthResult,
} from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { patchDriveEnvRequestSchema } from '@pagespace/lib/drive-envs/env-contract';
import {
  deleteEnv,
  renameEnv,
  readEnvDTO,
  resolveEnvInDrive,
  revokeEnv,
  setEnvAccessLevel,
  setEnvAgentExceptions,
  setEnvPaused,
  setEnvGlobalAssistantVisibility,
  toDriveEnvDTO,
} from '@/lib/drive-envs/drive-envs-runtime';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const AUTH_OPTIONS_READ = { allow: ['session', 'mcp'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session', 'mcp'] as const, requireCSRF: true };

/**
 * The access level and the per-agent exceptions are the signed-in owner's
 * alone (LEN-7, LEN-13): a SESSION, never a bearer token. A token is a client
 * acting for a user, not the person at the keyboard, and a bearer request
 * passes none of the origin and CSRF checks a session does — so on those two
 * PATCH branches a token is refused before any row is read, its owner's own
 * included. The service still checks the owner once a request gets there;
 * this only decides which KIND of principal may reach that check.
 *
 * @returns the refusal for a principal that is not a session; `null` for a session.
 */
function sessionOnlyRefusal(
  request: Request,
  auth: AuthResult,
  input: { driveId: string; envId: string; operation: 'set_access_level' | 'set_agent_exceptions'; setting: 'access level' | 'per-agent exceptions' },
): NextResponse | null {
  if (isSessionAuthResult(auth)) return null;
  auditRequest(request, {
    eventType: 'authz.access.denied',
    userId: auth.userId,
    resourceType: 'drive_env',
    resourceId: input.envId,
    details: { route: 'drive-envs', operation: input.operation, driveId: input.driveId, reason: 'session_required', principal: auth.tokenType },
    riskScore: 0.4,
  });
  return NextResponse.json(
    { error: `Only this machine's owner, signed in to PageSpace, can change its ${input.setting} — an API token cannot, not even the owner's own`, reason: 'session_required' },
    { status: 403 },
  );
}

export async function GET(request: Request, context: { params: Promise<{ driveId: string; envId: string }> }) {
  try {
    const { driveId, envId } = await context.params;
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;

    const scopeError = checkMCPDriveScope(auth, driveId);
    if (scopeError) return scopeError;

    if (!(await isPrincipalDriveMember(auth, driveId))) {
      auditRequest(request, {
        eventType: 'authz.access.denied',
        userId: auth.userId,
        resourceType: 'drive',
        resourceId: driveId,
        details: { route: 'drive-envs', operation: 'read', envId },
      });
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Not a member of this drive' }, { status: 403 }));
    }

    const env = await resolveEnvInDrive(envId, driveId);
    if (!env) return NextResponse.json({ error: 'Environment not found' }, { status: 404 });

    // Through the facts join: a LOCAL row handed bare to `toDriveEnvDTO` throws
    // (by design), which used to make this GET a 500 for every local env.
    return NextResponse.json({ env: await readEnvDTO(env) });
  } catch (error) {
    loggers.api.error('Failed to read drive environment', error instanceof Error ? error : new Error(String(error)));
    return NextResponse.json({ error: 'Failed to read environment' }, { status: 500 });
  }
}

/** One assistant per row, as the settings control and the audit name it. */
const exceptionKey = (exception: { readonly agent: 'global' | 'page'; readonly pageId?: string }): string =>
  exception.agent === 'global' ? 'global' : `page:${exception.pageId ?? ''}`;

export async function PATCH(request: Request, context: { params: Promise<{ driveId: string; envId: string }> }) {
  try {
    const { driveId, envId } = await context.params;
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;

    const scopeError = checkMCPDriveScope(auth, driveId);
    if (scopeError) return scopeError;

    const body = await request.json().catch(() => null);
    const parsed = patchDriveEnvRequestSchema.safeParse(body);
    if (!parsed.success) {
      // A client that predates access levels still sends the per-operation policy they replaced
      // (LEN-7): it is refused — never re-read as a level — and told what to use instead.
      if (body !== null && typeof body === 'object' && 'serverPolicy' in body) {
        return NextResponse.json(
          {
            error: 'Operations are no longer set one at a time: a computer has one access level (files_only | ask_me | full_access). This window is running an older PageSpace that cannot set it — update PageSpace, or choose the access level on the computer\'s settings page.',
          },
          { status: 400 },
        );
      }
      return NextResponse.json({ error: 'Exactly one of a non-empty environment name, an access level (files_only | ask_me | full_access), per-agent exceptions, paused (true | false), or visibleToGlobalAssistant (true | false) is required' }, { status: 400 });
    }

    // ---- visibleToGlobalAssistant: the env OWNER only (D-6). Whether the
    // global assistant may reach this environment at all. Default off, and
    // turning it on widens nothing about WHO may drive the machine.
    if (parsed.data.visibleToGlobalAssistant !== undefined) {
      const env = await resolveEnvInDrive(envId, driveId);
      if (!env) return NextResponse.json({ error: 'Environment not found' }, { status: 404 });
      if (env.substrate !== 'local') {
        // A Sprite env has no enrolling owner, so there is nobody this write
        // could be owner-checked against — refused rather than fallen back to
        // a drive role. See the column docblock.
        return NextResponse.json({ error: 'Only a local environment has an owner who can change this', reason: 'not_local' }, { status: 409 });
      }
      const visible = parsed.data.visibleToGlobalAssistant;
      const result = await setEnvGlobalAssistantVisibility({ envId, requesterId: auth.userId, visible });
      if (!result.ok) {
        if (result.reason === 'not_owner') {
          auditRequest(request, {
            eventType: 'authz.access.denied',
            userId: auth.userId,
            resourceType: 'drive_env',
            resourceId: envId,
            details: { route: 'drive-envs', operation: 'set_global_assistant_visibility', driveId, ownerId: result.ownerId },
            riskScore: 0.4,
          });
          return NextResponse.json(
            { error: `Only this machine's owner (the user who enrolled it, ${result.ownerId}) can change what the global assistant may reach — drive admins can delete or revoke it, but not drive it`, reason: 'not_owner', ownerId: result.ownerId },
            { status: 403 },
          );
        }
        if (result.reason === 'not_found') return NextResponse.json({ error: 'Environment not found' }, { status: 404 });
        return NextResponse.json({ error: 'This environment has been revoked', reason: 'revoked' }, { status: 409 });
      }
      auditRequest(request, {
        eventType: 'data.write',
        userId: auth.userId,
        resourceType: 'drive_env',
        resourceId: envId,
        details: { route: 'drive-envs', operation: 'set_global_assistant_visibility', driveId, envId, visibleToGlobalAssistant: result.visibleToGlobalAssistant },
      });
      // Re-read: the DTO must report the value as WRITTEN, not the row this
      // request read before the CAS.
      const updated = await resolveEnvInDrive(envId, driveId);
      return NextResponse.json({ env: await readEnvDTO(updated ?? env), visibleToGlobalAssistant: result.visibleToGlobalAssistant });
    }

    // ---- paused: STOP / RESUME, the env OWNER only (D-6; GA wave 3). Pauses
    // the env's grants without deleting it or revoking its key; a drive admin
    // who did not enrol the machine keeps Delete and is refused here.
    if (parsed.data.paused !== undefined) {
      const env = await resolveEnvInDrive(envId, driveId);
      if (!env) return NextResponse.json({ error: 'Environment not found' }, { status: 404 });
      if (env.substrate !== 'local') {
        return NextResponse.json({ error: 'Only a local environment can be stopped', reason: 'not_local' }, { status: 409 });
      }
      const operation = parsed.data.paused ? 'pause' : 'resume';
      const result = await setEnvPaused({ envId, requesterId: auth.userId, paused: parsed.data.paused });
      if (!result.ok) {
        if (result.reason === 'not_owner') {
          auditRequest(request, {
            eventType: 'authz.access.denied',
            userId: auth.userId,
            resourceType: 'drive_env',
            resourceId: envId,
            details: { route: 'drive-envs', operation, driveId, ownerId: result.ownerId },
            riskScore: 0.4,
          });
          return NextResponse.json(
            { error: `Only this machine's owner (the user who enrolled it, ${result.ownerId}) can stop or resume it — drive admins can delete or revoke it, but not drive it`, reason: 'not_owner', ownerId: result.ownerId },
            { status: 403 },
          );
        }
        if (result.reason === 'not_found') return NextResponse.json({ error: 'Environment not found' }, { status: 404 });
        return NextResponse.json({ error: 'This environment has been revoked', reason: 'revoked' }, { status: 409 });
      }
      // Honest about the MACHINE (as the approval revoke is): 200 only when it
      // signed an ack (or on Resume, which needs none); 202 when the pause went
      // out and was not acknowledged in time; `no_live_socket` means the
      // replica holding the socket delivers it on its next heartbeat (within
      // one ping interval). The grants are refused from this moment either way.
      const machine = 'machine' in result ? result.machine : null;
      auditRequest(request, {
        eventType: 'data.write',
        userId: auth.userId,
        resourceType: 'drive_env',
        resourceId: envId,
        details: { route: 'drive-envs', operation, driveId, envId, ...(machine !== null && { machine: machine.kind, ...(machine.kind === 'acknowledged' && { killed: machine.killed }) }) },
      });
      const body = { env: await readEnvDTO(env), paused: result.paused, ...(machine !== null && { machine: machine.kind, ...(machine.kind === 'acknowledged' && { killed: machine.killed }) }) };
      return NextResponse.json(body, { status: machine !== null && machine.kind === 'unacknowledged' ? 202 : 200 });
    }

    // ---- accessLevel: the env OWNER only (D-6; LEN-7, LEN-8, LEN-11). No
    // drive role is consulted: a plain member who enrolled the machine may;
    // an admin who did not may not. PageSpace's signing allow-set follows the
    // level in the same write, and the machine is told at once. The owner
    // must be a signed-in session, never a token (`sessionOnlyRefusal`).
    if (parsed.data.accessLevel !== undefined) {
      const notSession = sessionOnlyRefusal(request, auth, { driveId, envId, operation: 'set_access_level', setting: 'access level' });
      if (notSession) return notSession;
      const env = await resolveEnvInDrive(envId, driveId);
      if (!env) return NextResponse.json({ error: 'Environment not found' }, { status: 404 });
      if (env.substrate !== 'local') {
        return NextResponse.json({ error: 'Only a local computer has an access level', reason: 'not_local' }, { status: 409 });
      }
      const result = await setEnvAccessLevel({ envId, requesterId: auth.userId, accessLevel: parsed.data.accessLevel });
      if (!result.ok) {
        if (result.reason === 'not_owner') {
          auditRequest(request, {
            eventType: 'authz.access.denied',
            userId: auth.userId,
            resourceType: 'drive_env',
            resourceId: envId,
            details: { route: 'drive-envs', operation: 'set_access_level', driveId, ownerId: result.ownerId, accessLevel: parsed.data.accessLevel },
            riskScore: 0.4,
          });
          return NextResponse.json(
            { error: `Only this machine's owner (the user who enrolled it, ${result.ownerId}) can change its access level — drive admins can delete or revoke it, but not drive it`, reason: 'not_owner', ownerId: result.ownerId },
            { status: 403 },
          );
        }
        if (result.reason === 'not_found') return NextResponse.json({ error: 'Environment not found' }, { status: 404 });
        return NextResponse.json({ error: 'This environment has been revoked', reason: 'revoked' }, { status: 409 });
      }
      // Honest about the MACHINE, as a pause is: the level is stored and signs
      // from now on whatever the machine said; `machine` says whether the
      // machine has confirmed it applies it.
      const machine = result.machine;
      auditRequest(request, {
        eventType: 'data.write',
        userId: auth.userId,
        resourceType: 'drive_env',
        resourceId: envId,
        details: {
          route: 'drive-envs', operation: 'set_access_level', driveId, envId, accessLevel: result.accessLevel, machine: machine.kind,
          ...(machine.kind === 'acknowledged' && { effectiveLevel: machine.effectiveLevel }),
        },
        // Widening to Full access is the one change here an audit reader must not miss.
        riskScore: result.accessLevel === 'full_access' ? 0.5 : 0.2,
      });
      // Re-read: the DTO reports the row as WRITTEN and, on an ack, the level the machine said it applies.
      const updated = await resolveEnvInDrive(envId, driveId);
      const written = await readEnvDTO(updated ?? env);
      const body = {
        env: written,
        accessLevel: result.accessLevel,
        machine: machine.kind,
        // What the MACHINE said it applies, whenever the row holds its answer: the level itself for a fresh ack,
        // and for a level the machine already confirmed on this socket the one it reported then — so the settings
        // row repeats that report instead of falling back to the chosen level.
        ...(machine.kind === 'acknowledged' && { effectiveLevel: machine.effectiveLevel }),
        ...(machine.kind === 'already_acknowledged' && { effectiveLevel: written.substrate === 'local' ? written.effectiveAccessLevel : null }),
      };
      return NextResponse.json(body, { status: machine.kind === 'acknowledged' || machine.kind === 'already_acknowledged' ? 200 : 202 });
    }

    // ---- agentExceptions: the env OWNER only (D-6; LEN-13). The whole list
    // is replaced. Ask me is an option only on a Full access computer: at any
    // other level the computer already asks, so a NEW Ask me is refused, not
    // stored as a no-op. One already stored is another matter: the settings
    // control saves the WHOLE list, and refusing it there made every later
    // edit of another assistant's exception a 400 the owner could not read.
    // A stored Ask me off Full access does nothing, and applies again when the
    // computer returns to Full access — removing it is the owner's call.
    // The owner must be a signed-in session, never a token (`sessionOnlyRefusal`).
    if (parsed.data.agentExceptions !== undefined) {
      const notSession = sessionOnlyRefusal(request, auth, { driveId, envId, operation: 'set_agent_exceptions', setting: 'per-agent exceptions' });
      if (notSession) return notSession;
      const env = await resolveEnvInDrive(envId, driveId);
      if (!env) return NextResponse.json({ error: 'Environment not found' }, { status: 404 });
      if (env.substrate !== 'local') {
        return NextResponse.json({ error: 'Only a local computer has per-agent exceptions', reason: 'not_local' }, { status: 409 });
      }
      const current = await readEnvDTO(env);
      // The OWNER first (D-6). The level rule below answers 400 where the owner check answers 403,
      // so deciding it first would tell a signed-in non-owner whether this computer is at Full
      // access. The service's compare-and-set on the row remains the claim; this only orders the
      // refusals and keeps the owner's id out of the answer.
      if (('ownerId' in current ? current.ownerId : null) !== auth.userId) {
        auditRequest(request, {
          eventType: 'authz.access.denied',
          userId: auth.userId,
          resourceType: 'drive_env',
          resourceId: envId,
          details: { route: 'drive-envs', operation: 'set_agent_exceptions', driveId, reason: 'not_owner' },
          riskScore: 0.4,
        });
        return NextResponse.json(
          { error: "Only this machine's owner (the user who enrolled it) can change which assistants may use it — drive admins can delete or revoke it, but not drive it", reason: 'not_owner' },
          { status: 403 },
        );
      }
      const currentLevel = 'accessLevel' in current ? current.accessLevel : null;
      const storedExceptions = 'agentExceptions' in current ? current.agentExceptions : [];
      const storedAskMe = new Set(storedExceptions.filter((exception) => exception.level === 'ask_me').map(exceptionKey));
      const newAskMe = parsed.data.agentExceptions.filter((exception) => exception.level === 'ask_me' && !storedAskMe.has(exceptionKey(exception)));
      if (newAskMe.length > 0 && currentLevel !== 'full_access') {
        return NextResponse.json({ error: 'Ask me is an exception only on a computer at Full access — at any other level it already asks', reason: 'ask_me_needs_full_access' }, { status: 400 });
      }
      const result = await setEnvAgentExceptions({ envId, requesterId: auth.userId, agentExceptions: parsed.data.agentExceptions });
      if (!result.ok) {
        if (result.reason === 'not_owner') {
          auditRequest(request, {
            eventType: 'authz.access.denied',
            userId: auth.userId,
            resourceType: 'drive_env',
            resourceId: envId,
            details: { route: 'drive-envs', operation: 'set_agent_exceptions', driveId, ownerId: result.ownerId },
            riskScore: 0.4,
          });
          return NextResponse.json(
            // The row was re-owned between the read above and this write: the same refusal, and still no id in the body.
            { error: "Only this machine's owner (the user who enrolled it) can change which assistants may use it — drive admins can delete or revoke it, but not drive it", reason: 'not_owner' },
            { status: 403 },
          );
        }
        if (result.reason === 'not_found') return NextResponse.json({ error: 'Environment not found' }, { status: 404 });
        return NextResponse.json({ error: 'This environment has been revoked', reason: 'revoked' }, { status: 409 });
      }
      // Read on EVERY later call (LEN-14): nothing to restart, no machine round trip.
      auditRequest(request, {
        eventType: 'data.write',
        userId: auth.userId,
        resourceType: 'drive_env',
        resourceId: envId,
        details: {
          route: 'drive-envs', operation: 'set_agent_exceptions', driveId, envId,
          exceptions: result.agentExceptions.map((exception) => (exception.agent === 'global' ? 'global' : `page:${exception.pageId}`)),
          levels: result.agentExceptions.map((exception) => exception.level),
        },
      });
      const updated = await resolveEnvInDrive(envId, driveId);
      return NextResponse.json({ env: await readEnvDTO(updated ?? env), agentExceptions: result.agentExceptions });
    }

    // ---- name: drive administration (owner or admin), unchanged.
    if (!(await isPrincipalDriveOwnerOrAdmin(auth, driveId))) {
      auditRequest(request, {
        eventType: 'authz.access.denied',
        userId: auth.userId,
        resourceType: 'drive',
        resourceId: driveId,
        details: { route: 'drive-envs', operation: 'rename', envId },
      });
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Only drive owners and admins can rename environments' }, { status: 403 }));
    }

    if (!(await resolveEnvInDrive(envId, driveId))) {
      return NextResponse.json({ error: 'Environment not found' }, { status: 404 });
    }

    const result = await renameEnv({ envId, name: parsed.data.name ?? '' });
    if (!result.ok) {
      if (result.reason === 'not_found') return NextResponse.json({ error: 'Environment not found' }, { status: 404 });
      return NextResponse.json({ error: 'An environment with this name already exists' }, { status: 409 });
    }

    auditRequest(request, {
      eventType: 'data.write',
      userId: auth.userId,
      resourceType: 'drive',
      resourceId: driveId,
      details: { route: 'drive-envs', operation: 'rename', envId, name: result.env.name },
    });

    return NextResponse.json({ env: toDriveEnvDTO(result.env) });
  } catch (error) {
    loggers.api.error('Failed to update drive environment', error instanceof Error ? error : new Error(String(error)));
    return NextResponse.json({ error: 'Failed to update environment' }, { status: 500 });
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ driveId: string; envId: string }> }) {
  try {
    const { driveId, envId } = await context.params;
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;

    const scopeError = checkMCPDriveScope(auth, driveId);
    if (scopeError) return scopeError;

    if (!(await isPrincipalDriveOwnerOrAdmin(auth, driveId))) {
      auditRequest(request, {
        eventType: 'authz.access.denied',
        userId: auth.userId,
        resourceType: 'drive',
        resourceId: driveId,
        details: { route: 'drive-envs', operation: 'delete', envId },
      });
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Only drive owners and admins can delete environments' }, { status: 403 }));
    }

    const env = await resolveEnvInDrive(envId, driveId);
    if (!env) {
      return NextResponse.json({ error: 'Environment not found' }, { status: 404 });
    }

    // A local env's machine is revoked BEFORE the row goes: the stamp, the
    // sessions and the socket (C4). The row deletion then cascades the sibling
    // away; a later token mint finds nothing and fails either way.
    //
    // **But only when the row is actually going.** This used to run here,
    // unconditionally, before `deleteEnv` was called at all — so a delete
    // refused `409 live_sessions` had already stamped `revokedAt`, revoked
    // every session, closed the socket and made the daemon delete its key,
    // while the caller was told the delete did not happen. The cautious path
    // (omitting `?force` precisely to avoid harming live sessions) was the
    // destructive one, and per R-8 in the posture document it left an env that
    // can never take a new machine — the row is still there, so it cannot be
    // recreated. Found by the M1 exit gate, 2026-09-09.
    //
    // It is now the delete transaction's `beforeDelete`: it runs under the row
    // lock, AFTER the live-session guard has passed and immediately before the
    // row goes. There is no window in which a refusal has revoked anything,
    // and no re-check to race — the guard and the revoke are the same
    // critical section.
    // A one-cell box rather than a plain `let`: the assignment happens inside
    // the hook's closure, where narrowing cannot follow it, and TypeScript
    // would otherwise keep the variable at `null` for every later read.
    type RevokeReport = { sessionsRevoked: number; machine: string; alreadyRevoked: boolean };
    const performed: { revoked: RevokeReport | null } = { revoked: null };
    const revokeBeforeDelete = async (): Promise<void> => {
      const revocation = await revokeEnv({ envId, reason: 'owner_revoked' });
      if (revocation.ok) {
        performed.revoked = { sessionsRevoked: revocation.sessionsRevoked, machine: revocation.machine, alreadyRevoked: revocation.alreadyRevoked };
      }
    };

    // Opt-in by exact value: any other spelling reads as "not forced", so a
    // stray `?force` or `?force=0` can never destroy a drive's shared work.
    const force = new URL(request.url).searchParams.get('force') === 'true';
    const result = env.substrate === 'local'
      ? await deleteEnv({ envId, force, beforeDelete: revokeBeforeDelete })
      : await deleteEnv({ envId, force });
    const revoked = performed.revoked;

    // Audited only once the revoke has actually happened — which, since it is
    // the delete's `beforeDelete`, means only on a delete that succeeded. A
    // 409 writes no `auth.token.revoked` row, because it revoked nothing.
    if (revoked) {
      auditRequest(request, {
        eventType: 'auth.token.revoked',
        userId: auth.userId,
        resourceType: 'drive_env',
        resourceId: envId,
        details: { route: 'drive-envs', operation: 'revoke', driveId, ...revoked },
      });
    }

    // Three refusals (not_found, is_home, live_sessions), all terminal. There is deliberately no `teardown_failed`
    // arm any more: the delete now kills the Sprite only AFTER the row is gone,
    // so a kill this request could not confirm is the reclaim outbox's problem
    // rather than a failure to report — the environment IS deleted either way.
    if (!result.ok) {
      if (result.reason === 'not_found') return NextResponse.json({ error: 'Environment not found' }, { status: 404 });
      if (result.reason === 'is_home') {
        return NextResponse.json(
          { error: 'Home can’t be deleted — your assistants run in it. Use Rebuild to start it fresh, or rename it.', reason: 'is_home' },
          { status: 409 },
        );
      }
      return NextResponse.json(
        {
          error: 'Sessions are still running in this environment',
          reason: 'live_sessions',
          liveSessionCount: result.liveSessionCount,
        },
        { status: 409 },
      );
    }

    auditRequest(request, {
      eventType: 'data.delete',
      userId: auth.userId,
      resourceType: 'drive',
      resourceId: driveId,
      details: { route: 'drive-envs', operation: 'delete', envId, force, spriteTornDown: result.spriteTornDown, revoked },
    });

    return NextResponse.json({ deleted: true, spriteTornDown: result.spriteTornDown, ...(revoked && { revoked }) });
  } catch (error) {
    loggers.api.error('Failed to delete drive environment', error instanceof Error ? error : new Error(String(error)));
    return NextResponse.json({ error: 'Failed to delete environment' }, { status: 500 });
  }
}
