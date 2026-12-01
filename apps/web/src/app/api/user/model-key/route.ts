import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { isOnPrem } from '@pagespace/lib/deployment-mode';
import { isFeatureEnabled } from '@pagespace/lib/feature-flags/feature-flag-repository';
import type { SafeAccount } from '@pagespace/lib/agent-accounts/to-safe-account';
import { getAccountAuthority } from '@/lib/agent-accounts/account-authority-client';
import { actorFromAuth } from '@/lib/auth/request-actor';

const AUTH_OPTIONS_READ = { allow: ['session'] as const };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

/** The key itself is validated by the authority; this only bounds what is read from the request. */
const setModelKeyBody = z.object({ apiKey: z.string().min(1).max(600) }).strict();

/** A refused save: the person's mistake is 400, another change of their key still running is 409, anything else 503. */
function setRefusalStatus(reason: string): number {
  if (reason === 'key_invalid' || reason === 'key_rejected') return 400;
  return reason === 'conflict' ? 409 : 503;
}

/** What the settings card may show: never the key, never a fragment of it. */
function shownKey(account: SafeAccount | null) {
  return account === null ? null : { id: account.id, createdAt: account.createdAt, lastUsedAt: account.lastUsedAt, status: account.status };
}

/**
 * GET /api/user/model-key — whether the person may bring their own OpenRouter key (ADR 0009), whether this
 * deployment can use one, and their key's metadata. A key left from before the flag was switched off is still
 * shown, so the person can remove it (DELETE allows that); it is not used meanwhile.
 */
export async function GET(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
  if (isAuthError(auth)) return auth.error;
  const enabled = isOnPrem() ? false : await isFeatureEnabled('byok_model_key', auth.userId).catch(() => false);
  const authority = getAccountAuthority();
  if (isOnPrem() || authority === null) return NextResponse.json({ enabled, available: authority !== null, key: null });
  try {
    const key = await authority.getModelKey({ actor: actorFromAuth(auth) });
    return NextResponse.json({ enabled, available: true, key: shownKey(key) });
  } catch (error) {
    loggers.api.error('Error reading model key', error as Error);
    // Someone not enabled has nothing to manage here: a failed read must not break their Settings page.
    if (!enabled) return NextResponse.json({ enabled, available: true, key: null });
    return NextResponse.json({ error: 'Failed to read model key' }, { status: 500 });
  }
}

/**
 * PUT /api/user/model-key — store a new OpenRouter key. It goes to the credential plane once (write-only) and is
 * never returned; any previous key is revoked.
 */
export async function PUT(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;
  if (isOnPrem() || !(await isFeatureEnabled('byok_model_key', auth.userId).catch(() => false))) return NextResponse.json({ error: 'not_enabled' }, { status: 403 });
  const authority = getAccountAuthority();
  if (authority === null) return NextResponse.json({ error: 'not_configured' }, { status: 503 });

  const parsed = setModelKeyBody.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'key_invalid' }, { status: 400 });

  try {
    const result = await authority.setModelKey({ actor: actorFromAuth(auth), apiKey: parsed.data.apiKey });
    if (!result.ok && result.reason !== 'previous_key_active') {
      // Reason codes and ids only, never the key. The step that failed is logged by the authority's failure report.
      loggers.api.warn('Model key save refused', { userId: auth.userId, reason: result.reason });
      return NextResponse.json({ error: result.reason }, { status: setRefusalStatus(result.reason) });
    }
    if (!result.ok) loggers.api.warn('Model key saved; a previous key could not be revoked yet', { userId: auth.userId, reason: result.reason });
    // Stored and in use. `previousKeyActive`: an older key could not be revoked yet; the next save or removal retries it.
    auditRequest(request, { eventType: 'auth.token.created', userId: auth.userId, resourceType: 'agent_account', resourceId: result.account?.id ?? 'model_key' });
    return NextResponse.json({ key: shownKey(result.account), verified: result.verified ?? false, previousKeyActive: !result.ok }, { status: 201 });
  } catch (error) {
    loggers.api.error('Error storing model key', error as Error);
    return NextResponse.json({ error: 'Failed to store model key' }, { status: 500 });
  }
}

/**
 * DELETE /api/user/model-key — revoke the person's key; their calls go back to PageSpace's key. Allowed even
 * after the flag was switched off, so a key can always be removed.
 */
export async function DELETE(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;
  const authority = getAccountAuthority();
  if (authority === null) return NextResponse.json({ error: 'not_configured' }, { status: 503 });
  try {
    const result = await authority.removeModelKey({ actor: actorFromAuth(auth) });
    if (!result.ok) {
      loggers.api.warn('Model key removal refused', { userId: auth.userId, reason: result.reason });
      return NextResponse.json({ error: result.reason }, { status: result.reason === 'conflict' ? 409 : 503 });
    }
    auditRequest(request, { eventType: 'auth.token.revoked', userId: auth.userId, resourceType: 'agent_account', resourceId: 'model_key' });
    return NextResponse.json({ key: null });
  } catch (error) {
    loggers.api.error('Error removing model key', error as Error);
    return NextResponse.json({ error: 'Failed to remove model key' }, { status: 500 });
  }
}
