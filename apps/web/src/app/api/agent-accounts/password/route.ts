import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { isOnPrem } from '@pagespace/lib/deployment-mode';
import { getAccountAuthority } from '@/lib/agent-accounts/account-authority-client';
import { actorFromAuth } from '@/lib/auth/request-actor';

const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };
const ownerSchema = z.discriminatedUnion('kind', [z.object({ kind: z.literal('user') }).strict(), z.object({ kind: z.literal('agent_page'), agentPageId: z.string().min(1).max(64) }).strict()]);
const createBody = z
  .object({
    owner: ownerSchema,
    name: z.string().min(1).max(100),
    allowedOrigins: z.array(z.string().min(1).max(2_048)).min(1).max(10),
    username: z.string().min(1).max(256),
    password: z.string().min(1).max(1_024),
    totp: z.string().max(2_048).nullable(),
    ownership: z.enum(['dedicated', 'personal']),
    acknowledged: z.boolean(),
  })
  .strict();
const STATUS: Readonly<Record<string, number>> = { forbidden: 403, owner_not_found: 404, plane_unavailable: 503, store_refused: 502 };

/**
 * POST /api/agent-accounts/password
 * Create a website login for an agent (or your global assistant): the sites it may sign in to, a username, a
 * password and optionally an authenticator (TOTP) setup. The password and the TOTP seed go to the credential
 * vault once and are never returned; the answer is the account as the list shows it (username@site).
 *
 * Nothing here logs the body: neither the request nor a refusal carries the password anywhere but the plane.
 */
export async function POST(request: Request) {
  if (isOnPrem()) return NextResponse.json({ error: 'Not available' }, { status: 404 });
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;
  const authority = getAccountAuthority();
  if (authority === null) return NextResponse.json({ error: 'not_configured' }, { status: 503 });
  const parsed = createBody.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
  const { owner, ...input } = parsed.data;
  try {
    const result = await authority.createPasswordAccount({ actor: actorFromAuth(auth), owner, input });
    if (!result.ok) return NextResponse.json({ error: result.reason }, { status: STATUS[result.reason] ?? 400 });
    auditRequest(request, { eventType: 'authz.permission.granted', userId: auth.userId, resourceType: 'agent_account', resourceId: result.account.id, details: { change: 'create', kind: 'password' } });
    return NextResponse.json({ account: result.account }, { status: 201 });
  } catch (error) {
    // The error's name only: a message could carry request bytes.
    loggers.api.error('Error creating a website-login agent account', { name: error instanceof Error ? error.name : 'unknown' });
    return NextResponse.json({ error: 'Failed to create the account' }, { status: 500 });
  }
}
