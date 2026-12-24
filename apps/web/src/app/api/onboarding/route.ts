import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { audit } from '@pagespace/lib/audit/audit-log';
import { isFeatureEnabled } from '@pagespace/lib/feature-flags/feature-flag-repository';
import {
  getOnboardingState,
  markOnboardingComplete,
  startOnboarding,
} from '@pagespace/lib/onboarding/onboarding-state';
import { recordOnboardingContext } from '@pagespace/lib/onboarding/onboarding-memory';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

/** Off by default, and off when it cannot be read: the person then gets the welcome modal. */
const firstConversationEnabled = (userId: string) => isFeatureEnabled('first_conversation', userId).catch(() => false);

/**
 * GET /api/onboarding — which first-run flow, if any, this person should see.
 *
 * `needsOnboarding` is the welcome modal's question, and only that: it is false for
 * someone whose first run is the first conversation. `firstConversation` is null for
 * everyone else, and otherwise says whether they have finished, and which conversation
 * is their first, once they have started one.
 *
 * Deliberately a distinct endpoint rather than a field on display-preferences:
 * that surface is a settings-facing store of display toggles whose GET returns a
 * fixed shape, and onboarding completion is user lifecycle state. Keeping them
 * apart also means the client can distinguish "still loading" from "not
 * onboarded" — folding it into a hook that defaults every flag to `false` while
 * loading would flash the modal at every returning user on every page load.
 */
export async function GET(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;

    const [enabled, { completed, conversationId }] = await Promise.all([
      firstConversationEnabled(auth.userId),
      getOnboardingState(auth.userId),
    ]);
    return NextResponse.json({
      needsOnboarding: !enabled && !completed,
      firstConversation: enabled ? { completed, conversationId } : null,
    });
  } catch (error) {
    loggers.api.error('Failed to read onboarding state', { error });
    return NextResponse.json({ error: 'Failed to read onboarding state' }, { status: 500 });
  }
}

/**
 * Start: `{ action: 'start', conversationId, firstRequest? }`. Answers with the
 * person's first conversation, which is an earlier one if they had already started.
 */
async function start(userId: string, conversationId: unknown, firstRequest: string) {
  if (typeof conversationId !== 'string' || !conversationId) {
    return NextResponse.json({ error: 'conversationId is required' }, { status: 400 });
  }
  if (!(await firstConversationEnabled(userId))) {
    return NextResponse.json({ error: 'The first conversation is not available' }, { status: 409 });
  }
  const result = await startOnboarding(userId, conversationId);
  if (result.status === 'already_completed') {
    return NextResponse.json({ error: 'Onboarding is already complete' }, { status: 409 });
  }
  if (result.status === 'not_eligible') {
    return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
  }

  // Only the conversation that IS their first one brings the first request. A failed
  // memory write does not stop the conversation: the request is in the chat too, and
  // sending the same start again retries the write.
  let remembered = false;
  if (result.conversationId === conversationId && firstRequest.trim()) {
    try {
      remembered = (await recordOnboardingContext(userId, { firstRequest })).written;
    } catch (error) {
      loggers.api.error('Failed to save the first request to About You', { error });
    }
  }

  audit({ eventType: 'admin.settings.changed', userId, resourceType: 'onboarding_start' });
  return NextResponse.json({ ok: true, conversationId: result.conversationId, remembered });
}

/**
 * POST /api/onboarding — `action: 'start'` (above), or finish, the default: remember
 * what they told us, then record completion.
 *
 * Order matters: completion is the irreversible step. See the note at the write
 * itself.
 */
export async function POST(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;

    // Parsed directly rather than swallowed into `{}`: a malformed body used to
    // fall through and permanently mark onboarding complete while silently
    // discarding the context, leaving the user no way to retry the flow.
    const body = await request.json();
    const scaleLabel = typeof body?.scaleLabel === 'string' ? body.scaleLabel : '';
    const firstRequest = typeof body?.firstRequest === 'string' ? body.firstRequest : '';
    const action = body?.action ?? 'finish';
    if (action === 'start') return await start(auth.userId, body.conversationId, firstRequest);
    if (action !== 'finish') return NextResponse.json({ error: 'Unknown action' }, { status: 400 });

    // Memory FIRST, completion second. Completion is the irreversible half: once
    // it is stamped the modal never returns, so if the order were reversed a
    // failed memory write would lose the user's answers for good — and the copy
    // promises "it remembers". Writing first means a failure here leaves the
    // flow available to try again.
    let remembered = false;
    if (firstRequest.trim()) {
      const result = await recordOnboardingContext(auth.userId, { scaleLabel, firstRequest });
      remembered = result.written;
    }

    await markOnboardingComplete(auth.userId);

    // Audited because this writes to the user record and, when `remembered` is
    // true, to the About You memory page that every agent subsequently reads.
    audit({
      eventType: 'admin.settings.changed',
      userId: auth.userId,
      resourceType: 'onboarding_completion',
    });

    return NextResponse.json({ ok: true, remembered });
  } catch (error) {
    // A malformed body is the caller's error, not ours — reporting it as a 500
    // would send the client into retry/alerting paths meant for server faults.
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    loggers.api.error('Failed to complete onboarding', { error });
    return NextResponse.json({ error: 'Failed to complete onboarding' }, { status: 500 });
  }
}
