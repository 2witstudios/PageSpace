import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { decryptUserRow } from '@pagespace/lib/auth/user-repository';
import { maskEmail } from '@pagespace/lib/audit/mask-email';
import { peekPasskeyRegisterHandoff } from '@pagespace/lib/auth/passkey-register-handoff';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import {
  checkDistributedRateLimit,
  DISTRIBUTED_RATE_LIMITS,
} from '@pagespace/lib/security/distributed-rate-limit';
import {
  checkPasskeyRegisterSession,
  getClientIP,
} from '@/lib/auth';

/**
 * POST /api/auth/passkey/register/account
 *
 * Read-only companion to `.../register/options`. Given the desktop handoff
 * token, returns the display name and masked email of the account a passkey
 * would be added to, so the external-browser page can show the person WHICH
 * account they are about to add a passkey to before the WebAuthn prompt, and
 * can stop if the browser is already signed in as someone else.
 *
 * Non-destructive: it only `peek`s the handoff — it does NOT consume it and does
 * NOT set the options-issued marker — so the real ceremony's options + verify
 * still succeed afterwards. The handoff token is the capability (minted against
 * a session, TTL-bound); whoever holds it could already register a passkey, so
 * returning a masked identity to it is strictly less than that capability.
 */
export async function POST(req: Request) {
  try {
    const clientIP = getClientIP(req);

    let handoffToken: string | null = null;
    try {
      const body = (await req.json()) as { handoffToken?: unknown };
      handoffToken = typeof body.handoffToken === 'string' ? body.handoffToken : null;
    } catch {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }
    if (!handoffToken) {
      return NextResponse.json(
        { error: 'Missing handoff token', code: 'HANDOFF_INVALID' },
        { status: 400 },
      );
    }

    // Reachable with only the token, so cap probing by IP. Its own rate-limit
    // key (the PASSKEY_OPTIONS policy is reused only for its limits, not shared
    // counters), so probing here can't exhaust the options budget or vice versa.
    const rl = await checkDistributedRateLimit(
      `passkey_register_account:${clientIP}`,
      DISTRIBUTED_RATE_LIMITS.PASSKEY_OPTIONS,
    );
    if (!rl.allowed) {
      return NextResponse.json(
        { error: 'Too many requests', retryAfter: rl.retryAfter },
        { status: 429 },
      );
    }

    const peeked = await peekPasskeyRegisterHandoff(handoffToken);
    if (!peeked) {
      auditRequest(req, {
        eventType: 'security.suspicious.activity',
        riskScore: 0.6,
        details: { reason: 'passkey_handoff_invalid', flow: 'register_account' },
      });
      return NextResponse.json(
        { error: 'Invalid or expired handoff token', code: 'HANDOFF_INVALID' },
        { status: 401 },
      );
    }

    const row = await db.query.users.findFirst({
      where: eq(users.id, peeked.userId),
      columns: { id: true, name: true, email: true, suspendedAt: true },
    });
    if (!row) {
      return NextResponse.json(
        { error: 'Account not found', code: 'HANDOFF_INVALID' },
        { status: 401 },
      );
    }
    // A suspended account can't register a passkey (the options endpoint refuses
    // it too), so don't offer the confirm step for one.
    if (row.suspendedAt) {
      return NextResponse.json(
        { error: 'Account suspended', code: 'USER_SUSPENDED' },
        { status: 403 },
      );
    }
    const decrypted = await decryptUserRow(row);

    // The browser usually has no session when the desktop app opened it, so a
    // missing session is NORMAL and not a reason to stop, and neither is an
    // expired or otherwise invalid session cookie. Only a VALID session for a
    // DIFFERENT user is — that passkey would be added to the handoff's account,
    // not the one the browser is signed in as. A session for the same user is
    // fine. If the session check itself FAILS (an error, not "no session"),
    // refuse with a retryable error rather than silently treating it as signed
    // out, which would skip the different-account stop.
    let sessionMismatch = false;
    try {
      sessionMismatch = (await checkPasskeyRegisterSession(req, peeked.userId)) === 'mismatch';
    } catch {
      return NextResponse.json(
        { error: 'Could not check your session, please try again', code: 'SESSION_CHECK_FAILED', retryable: true },
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      );
    }

    return NextResponse.json(
      {
        name: decrypted.name,
        maskedEmail: maskEmail(decrypted.email),
        sessionMismatch,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    loggers.auth.error('passkey register account lookup failed', {
      error: err instanceof Error ? err.message : 'unknown',
    });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
