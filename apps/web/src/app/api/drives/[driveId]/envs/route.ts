/**
 * Drive Environments API — `/api/drives/[driveId]/envs`.
 *
 * An environment is a PERSISTENT, drive-owned machine: named, shared by the
 * drive's members, and outliving every session that runs inside it. It is drive
 * INFRASTRUCTURE, which is why this route family nests under the drive (unlike
 * `/api/agent-workspaces/**`, which is flat because a session belongs to no
 * single container) and why its write verbs are owner/admin-only.
 *
 * GET    → { envs: DriveEnvDTO[] }   — any accepted member of the drive
 * POST   { name } → 201 { env }      — drive OWNER or ADMIN
 *
 * SHIPS DARK: nothing in the UI links here yet. The routes exist so the
 * sessions-inside-an-env work has something to build against.
 *
 * Two refusals are worth naming, because they are the ones a client will meet:
 * `409 name_taken` (an env is addressed by name, so `(driveId, name)` is
 * unique) and `402 env_limit_reached` / `403 tier_ineligible` from the per-plan
 * environment allowance — an env row is the billed persistence unit, metered
 * against the DRIVE OWNER, so a free-tier drive gets none at all.
 *
 * **Choosing a LOCAL computer's access level takes a signed-in session** (LEN-7),
 * exactly as changing one does: a token may create a computer at the default
 * (Ask me) and is refused 403 `session_required` when it names a level.
 */

import { NextResponse } from 'next/server';
import {
  authenticateRequestWithOptions,
  isAuthError,
  isSessionAuthResult,
  checkMCPDriveScope,
  isPrincipalDriveMember,
  isPrincipalDriveOwnerOrAdmin,
} from '@/lib/auth';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { orgPolicyRefusalResponse } from '@/lib/orgs/org-policy-refusal-response';
import { createDriveEnvRequestSchema } from '@pagespace/lib/drive-envs/env-contract';
import { accessLevelOps, DEFAULT_ACCESS_LEVEL } from '@pagespace/lib/env-bridge/access-level';
import { sessionOnlyRefusal } from '@/lib/drive-envs/session-only';
import { createEnvInDrive, listEnvsInDrive, toDriveEnvDTO } from '@/lib/drive-envs/drive-envs-runtime';
import { isFreeHomeComputeEnabled } from '@pagespace/lib/billing/sandbox-eligibility';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const AUTH_OPTIONS_READ = { allow: ['session', 'mcp'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session', 'mcp'] as const, requireCSRF: true };

export async function GET(request: Request, context: { params: Promise<{ driveId: string }> }) {
  try {
    const { driveId } = await context.params;
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;

    const scopeError = checkMCPDriveScope(auth, driveId);
    if (scopeError) return scopeError;

    // Reading the drive's machines is a MEMBER capability: an env is shared
    // infrastructure, and a member who may spawn a session inside one has to be
    // able to see it exists. Administering it is a different question, below.
    if (!(await isPrincipalDriveMember(auth, driveId))) {
      auditRequest(request, {
        eventType: 'authz.access.denied',
        userId: auth.userId,
        resourceType: 'drive',
        resourceId: driveId,
        details: { route: 'drive-envs', operation: 'list' },
      });
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Not a member of this drive' }, { status: 403 }));
    }

    return NextResponse.json({ envs: await listEnvsInDrive(driveId) });
  } catch (error) {
    loggers.api.error('Failed to list drive environments', error instanceof Error ? error : new Error(String(error)));
    return NextResponse.json({ error: 'Failed to list environments' }, { status: 500 });
  }
}

export async function POST(request: Request, context: { params: Promise<{ driveId: string }> }) {
  try {
    const { driveId } = await context.params;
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
        details: { route: 'drive-envs', operation: 'create' },
      });
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Only drive owners and admins can create environments' }, { status: 403 }));
    }

    const body = await request.json().catch(() => null);
    const parsed = createDriveEnvRequestSchema.safeParse(body);
    if (!parsed.success) {
      // Name the field that failed: an unknown substrate is not a name problem,
      // and a blank label is invalid rather than merely missing.
      const failed = new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? '')));
      const error = failed.has('substrate')
        ? "substrate must be 'sprite' or 'local'"
        : failed.has('label')
          ? 'A machine label (1–64 characters) is required for a local environment'
          : failed.has('accessLevel')
            ? 'accessLevel must be one of files_only, ask_me or full_access'
            // A stale client still sends the old per-operation policy (LEN-7 removed it): say what to send instead.
            : parsed.error.issues.some((issue) => /unrecognized/i.test(issue.message))
              ? 'Unknown field: a local environment takes a label and an access level (files_only | ask_me | full_access), not a server policy'
              : failed.has('name')
                ? 'A non-empty environment name is required'
                : 'Invalid environment request';
      return NextResponse.json({ error }, { status: 400 });
    }

    // Local environments (the user's own machine via the zero-trust bridge)
    // are a cloud OPT-IN: never minted — and never a Sprite env in their
    // place — unless the deployment turned them on.
    if (parsed.data.substrate === 'local' && !isLocalEnvsEnabled()) {
      return NextResponse.json({ error: 'Local environments are not enabled on this deployment' }, { status: 501 });
    }

    // CHOOSING a computer's access level is the signed-in owner's — at create as
    // much as after (LEN-7): a token may create one at the default, never name a
    // level. The refusal comes before any write, as the PATCH ones do.
    if (parsed.data.substrate === 'local' && parsed.data.accessLevel !== undefined && !isSessionAuthResult(auth)) {
      const notSession = sessionOnlyRefusal(request, auth, { driveId, envId: '', operation: 'create_local', setting: 'access level' });
      if (notSession) return notSession;
    }

    // The ACCESS LEVEL is the dialog's choice (LEN-7; Ask me when none is
    // given), written in the same transaction as the code hash together with
    // the signing allow-set derived from it — so the column's deny-all default
    // is never reached here and the two can never disagree.
    const local = parsed.data.substrate === 'local'
      ? { label: parsed.data.label, ownerId: auth.userId, accessLevel: parsed.data.accessLevel ?? DEFAULT_ACCESS_LEVEL }
      : undefined;
    const result = await createEnvInDrive({ driveId, name: parsed.data.name, createdBy: auth.userId, local });
    if (!result.ok) {
      if (result.reason === 'drive_not_found') {
        return NextResponse.json({ error: 'Drive not found' }, { status: 404 });
      }
      if (result.reason === 'name_taken') {
        return NextResponse.json({ error: 'An environment with this name already exists' }, { status: 409 });
      }
      if (result.reason === 'org_policy') {
        return orgPolicyRefusalResponse({ code: 'org_policy', policy: 'persistentEnvironments', status: 403, message: result.message });
      }
      if (result.reason === 'org_lapsed') {
        // SEAT-9: a lapsed org creates no new environment until an Owner or Admin reactivates billing.
        return NextResponse.json({ error: result.message, code: 'org_lapsed' }, { status: 402 });
      }
      if (result.reason === 'member_cap_reached') {
        // [D-OW-28] The env's compute would count against this member's cap, and it is reached.
        return NextResponse.json({ error: result.message, code: 'org_member_cap_reached' }, { status: 402 });
      }
      // Quota. The two denials get DIFFERENT statuses because they have
      // different remedies: an ineligible tier is a forbidden feature (403),
      // a reached ceiling is a payment-required upgrade or a deletion (402) —
      // the same split the sandbox quota surfaces elsewhere.
      auditRequest(request, {
        eventType: 'authz.access.denied',
        userId: auth.userId,
        resourceType: 'drive',
        resourceId: driveId,
        details: { route: 'drive-envs', operation: 'create', denial: result.denial, limit: result.limit },
      });
      return NextResponse.json(
        {
          error:
            result.denial === 'tier_ineligible'
              ? isFreeHomeComputeEnabled()
                ? 'The Free plan includes your Home environment. Creating another one requires a Pro plan or above.'
                : 'Environments are not available on this plan'
              : 'Environment limit reached for this plan',
          reason: result.denial,
          limit: result.limit,
        },
        { status: result.denial === 'tier_ineligible' ? 403 : 402 },
      );
    }

    auditRequest(request, {
      eventType: 'data.write',
      userId: auth.userId,
      resourceType: 'drive',
      resourceId: driveId,
      details: { route: 'drive-envs', operation: 'create', envId: result.env.id, name: result.env.name, substrate: result.env.substrate },
    });

    // A local env is born disconnected (no machine has enrolled yet) and the
    // one-time code rides the response ONCE — the server keeps only its hash.
    if (local && result.enrollment) {
      return NextResponse.json(
        {
          // A freshly minted machine: the caller owns it, nothing advertised yet, not paused.
          env: toDriveEnvDTO(result.env, {
            label: local.label, status: 'disconnected', enrolled: false, serverPolicy: { ops: accessLevelOps(local.accessLevel), checkpoint: false },
            ownerId: auth.userId, capabilities: null, paused: false,
            // As minted: the level chosen, nothing reported by a machine yet, no exceptions.
            accessLevel: local.accessLevel, effectiveAccessLevel: null, agentExceptions: [],
          }),
          enrollment: { enrollmentId: result.enrollment.enrollmentId, code: result.enrollment.code, expiresAt: result.enrollment.expiresAt.toISOString() },
        },
        { status: 201 },
      );
    }
    return NextResponse.json({ env: toDriveEnvDTO(result.env) }, { status: 201 });
  } catch (error) {
    loggers.api.error('Failed to create drive environment', error instanceof Error ? error : new Error(String(error)));
    return NextResponse.json({ error: 'Failed to create environment' }, { status: 500 });
  }
}
