/**
 * THE CHAT PIPELINE ENTRY: every turn, a person's or a worker's, starts here and runs on the page its chat is on
 * (`runPageChatTurn`).
 *
 * This file owns what comes before the turn: the browser session header, authentication, the body limit and the parse,
 * reading what the turn asks for, and the timer. `POST /api/ai/chat` uses all of it; the signed internal dispatch has
 * its own proof of who acts, so it enters at {@link dispatchChatTurn}.
 */
import { NextResponse } from 'next/server';
import {
  authenticateRequestWithOptions,
  isAuthError,
  type AuthResult,
} from '@/lib/auth';
import { validateBrowserSessionIdHeader } from '@/lib/ai/core/browser-session-id-validation';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { AIMonitoring } from '@pagespace/lib/monitoring/ai-monitoring';
import { runPageChatTurn } from './page-chat-turn';
import { createTurnTimer, endTurnAfter, type TurnTimer } from '@/lib/ai/core/turn-timing';
import { CHAT_BODY_TOO_LARGE_BODY, CHAT_MAX_BODY_BYTES } from './chat-body-limit';
import { readBytesWithCap } from '@/lib/http/read-body-with-cap';
import { resolveTurnIntent } from './turn-request';
import type { DeliveredMessageSource } from './user-message-save-refusal';
import { queuedByOf } from '@/lib/ai/shared/queued-by';

const CHAT_AUTH = { allow: ['session', 'mcp'] as const, requireCSRF: true };

/**
 * How far short of the limit a body may arrive and still be read as the middleware clone's cut.
 *
 * Next's clone stops at the last whole chunk UNDER the limit (`getCloneableBody` ends both
 * branches on the chunk that would cross it), so a truncated body reaches the route a little
 * short of `CHAT_MAX_BODY_BYTES` — never at or over it. Socket chunks are 16–64KB; 1MB is
 * ample margin without letting an ordinary malformed body (which is small) read as truncation.
 */
const TRUNCATION_MARGIN_BYTES = 1024 * 1024;

const bodyTooLarge = (): NextResponse => NextResponse.json(CHAT_BODY_TOO_LARGE_BODY, { status: 413 });

/**
 * Whether an unparseable body is one that arrived CUT SHORT rather than one that was malformed
 * as sent. Either it is shorter than the length its sender declared, or it declared none and
 * stopped within a chunk of the limit — the signature of the middleware clone's truncation.
 */
const looksTruncated = (receivedBytes: number, declaredLength: number | null): boolean =>
  declaredLength !== null
    ? receivedBytes < declaredLength
    : receivedBytes >= CHAT_MAX_BODY_BYTES - TRUNCATION_MARGIN_BYTES;

export async function handleChatTurn(request: Request): Promise<Response> {
  const startTime = Date.now();
  // Armed at entry, before auth and body parse, so the watchdog can report a turn that is
  // stuck in either of them; `dispatchChatTurn` takes it over from here.
  const timer = createTurnTimer({ receivedAt: startTime });
  return endTurnAfter(timer, () => authenticateAndDispatch(request, timer, startTime));
}

async function authenticateAndDispatch(
  request: Request,
  timer: TurnTimer,
  startTime: number,
): Promise<Response> {
  // 1. Browser session header. A synthetic `agent-dispatch-<id>` is what server-side dispatch sends.
  const browserSessionIdResult = validateBrowserSessionIdHeader(
    request.headers.get('X-Browser-Session-Id'),
  );
  if (!browserSessionIdResult.ok) {
    return NextResponse.json(
      { error: browserSessionIdResult.message },
      { status: browserSessionIdResult.status },
    );
  }
  const browserSessionId = browserSessionIdResult.browserSessionId;

  // 2. Authentication.
  const auth = await authenticateRequestWithOptions(request, CHAT_AUTH);
  if (isAuthError(auth)) {
    loggers.ai.warn('AI Chat API: Authentication failed');
    auditRequest(request, {
      eventType: 'authz.access.denied',
      resourceType: 'ai_chat',
      resourceId: 'post',
      details: { reason: 'auth_failed', method: 'POST', authFailureReason: auth.authFailureReason },
      riskScore: 0.5,
    });
    return auth.error;
  }
  timer.mark('authenticated');

  // 3. Body size guard — before parsing, against the SAME limit the
  //    middleware body clone uses (next.config.ts), so a body this accepts is one that
  //    reached it whole.
  const declaredHeader = request.headers.get('content-length');
  const declaredLength = declaredHeader !== null && /^\d+$/.test(declaredHeader.trim())
    ? Number.parseInt(declaredHeader, 10)
    : null;
  if (declaredLength !== null && declaredLength > CHAT_MAX_BODY_BYTES) {
    loggers.ai.warn('AI Chat API: Request body too large', { contentLength: declaredLength });
    return bodyTooLarge();
  }

  // 4. Parse. Read as bytes first so a failure can say whether the body arrived WHOLE.
  //
  //    A body cut short — by the middleware clone, or a sender that stopped early — is the
  //    production outage's shape: "Unterminated string in JSON", which used to surface as a
  //    generic 500 and, on the client, as "could not complete" on every follow-up. It is a
  //    typed 413 now, which the composer can explain.
  //
  //    Any OTHER unparseable body keeps the response it always had: the route's outer catch
  //    answered 500 with this exact message, and also wrote a `success:false`
  //    usage row (below) — preserved, so nothing that watches those signals sees a change.
  //
  //    Read against the limit, so a sender with no (or a lying) `content-length` cannot make
  //    the route buffer past it: going over is refused the moment it happens.
  //
  //    Only a read that COMPLETED can have arrived short: a read that threw (the client aborted,
  //    the socket reset) is not a body too large, and "remove some attachments" would be wrong.
  let body: Record<string, unknown>;
  let receivedBytes: number | null = null;
  try {
    const raw = await readBytesWithCap(request, CHAT_MAX_BODY_BYTES);
    if (raw === null) return bodyTooLarge();
    receivedBytes = raw.byteLength;
    body = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
  } catch (error) {
    if (receivedBytes !== null && looksTruncated(receivedBytes, declaredLength)) {
      loggers.ai.warn('AI Chat API: Request body truncated', { receivedBytes, declaredLength });
      return bodyTooLarge();
    }
    return unparseableBody(error, auth, Date.now() - startTime);
  }

  // 5. The turn itself.
  return dispatchChatTurn({
    request,
    auth,
    browserSessionId,
    body,
    timer,
  });
}

/**
 * The turn: everything after "who is this, and is the body readable".
 *
 * Split from {@link handleChatTurn} for the one caller that has established its actor by other means: `POST
 * /api/internal/agent-dispatch` authenticates a SERVICE over an HMAC and takes the acting user from the signed payload.
 */
export async function dispatchChatTurn({
  request,
  auth,
  browserSessionId,
  body,
  timer: entryTimer,
  callerKeySource,
  messageSource,
}: {
  request: Request;
  auth: AuthResult;
  browserSessionId: string;
  body: Record<string, unknown>;
  /** BYOK (ADR 0009): a dispatched worker's turn keeps the key its dispatching run was on. */
  callerKeySource?: 'managed' | 'user_key';
  /**
   * The trusted source of the delivered user message — an agent's message or its scheduled wakeup. Only the signed internal
   * dispatch hop sets it; `handleChatTurn` never does, so no public request can label its own message.
   */
  messageSource?: DeliveredMessageSource;
  /**
   * The timer `handleChatTurn` armed at request entry, so TTFT and the watchdog cover
   * auth and body parse. A caller that authenticated by other means passes none.
   */
  timer?: TurnTimer;
}): Promise<Response> {
  // Time-to-first-token instrumentation. Owned HERE so every turn has one start point and one end: a turn that returns
  // without handing a stream to the pump (refusal, /help, error) is ended by `endTurnAfter`; a turn that did hand one
  // off is ended by the pump when the stream drains.
  const timer = entryTimer ?? createTurnTimer({ receivedAt: Date.now() });
  if (!entryTimer) timer.mark('authenticated');
  timer.annotate({ userId: auth.userId });
  return endTurnAfter(timer, () =>
    readAndRunTurn({ request, auth, browserSessionId, body, timer, callerKeySource, messageSource }),
  );
}

async function readAndRunTurn({
  request,
  auth,
  browserSessionId,
  body,
  timer,
  callerKeySource,
  messageSource,
}: {
  request: Request;
  auth: AuthResult;
  browserSessionId: string;
  body: Record<string, unknown>;
  timer: TurnTimer;
  callerKeySource?: 'managed' | 'user_key';
  messageSource?: DeliveredMessageSource;
}): Promise<Response> {
  // The turn, resolved ONCE: the page turn reads this intent and never the request's message array (CHAT-2). An
  // unusable body is refused here.
  const resolved = resolveTurnIntent(body);
  if (!resolved.ok) {
    loggers.ai.warn('Chat turn refused: invalid turn', { reason: resolved.error });
    return NextResponse.json({ error: 'invalid turn', details: resolved.error }, { status: 400 });
  }
  const { intent } = resolved;
  timer.annotate({ turnKind: intent.kind, turnSource: resolved.source });

  // A queued message sends itself, and goes out with whatever session the browser holds by then. Another
  // tab can have signed someone else in since, which the sending tab may not know yet; this can't miss it.
  const queuedBy = intent.kind === 'user_message' ? queuedByOf(intent.message) : null;
  if (queuedBy !== null && queuedBy !== auth.userId) {
    loggers.ai.warn('Chat turn refused: queued by another account');
    return NextResponse.json({ error: 'queued_by_another_account' }, { status: 409 });
  }

  return runPageChatTurn({ request, auth, browserSessionId, body, intent, timer, callerKeySource, messageSource });
}

/** The response an unparseable body has always produced, and the usage row it records. */
async function unparseableBody(error: unknown, auth: AuthResult, duration: number): Promise<Response> {
  loggers.ai.error('AI Chat API Error', error as Error, {
    userId: auth.userId,
    chatId: undefined,
    provider: undefined,
    model: undefined,
  });
  await AIMonitoring.trackUsage({
    userId: auth.userId || 'unknown',
    provider: 'unknown',
    model: 'unknown',
    source: 'chat',
    duration,
    success: false,
    error: error instanceof Error ? error.message : 'Unknown error',
    metadata: { errorType: error instanceof Error ? error.name : 'UnknownError' },
  }).catch(() => {});
  return NextResponse.json(
    { error: 'Failed to process chat request. Please try again.' },
    { status: 500 },
  );
}
