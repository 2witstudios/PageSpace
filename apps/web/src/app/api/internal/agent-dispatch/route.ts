/**
 * POST /api/internal/agent-dispatch
 *
 * A worker verb (`spawn_session` / `send_session`) delivering one turn into a
 * worker's conversation.
 *
 * SERVER-TO-SERVER ONLY. There is no user session on this request — the caller
 * is this same app, running a tool for an actor it has already authorized in the
 * tool layer. It proves that with an HMAC over the raw body, the same signature
 * `/api/broadcast`, `/api/realtime/attach` and `/api/internal/voice/bridge` use,
 * verified BEFORE the body is parsed. The acting user id is then taken from the
 * signed payload and every downstream permission check runs against it — a valid
 * signature authenticates the SERVICE, never the user, so nothing below treats it
 * as authorization for a particular person's data.
 *
 * WHY THIS ROUTE EXISTS. Dispatch used to POST `/api/ai/chat` while REPLAYING the
 * calling user's cookie/Bearer, which made a live browser-ish credential a
 * precondition for one agent messaging another. Every server-side surface — the
 * voice bridge, cron, the workflow executor, the mention responder — has none by
 * construction and was refused outright. Signing instead of borrowing removes
 * that precondition, and with it the CSRF-minting machinery and the forwarded-
 * cookie surface that came with replay.
 *
 * It calls `dispatchChatTurn`, which `handleChatTurn` reaches after authenticating a public request, so a dispatched turn
 * and a browser turn are the same turn.
 *
 * A dispatch that names no page was recorded before every chat had one. The chat's own row says which page it is on;
 * a chat on no page is refused and logged, never skipped. A DRIVE-SCOPED credential is refused on that path outright.
 *
 * NOT rate-limited or credit-gated here: the turn it delivers runs through the
 * standard pipeline, which gates and meters it exactly as it would a human's.
 */

import { NextResponse } from 'next/server';
import {
  AGENT_DISPATCH_SIGNATURE_HEADER,
  parseSignedAgentDispatch,
} from '@pagespace/lib/auth/agent-dispatch-payload';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { loadServicePrincipal } from '@/lib/auth';
import { messageRepository } from '@/lib/repositories/message-repository';
import { pageOfOwnChat } from '@/lib/conversations/page-of-chat';
import { dispatchChatTurn } from '@/lib/ai/chat-pipeline/handle-chat-turn';
import { CHAT_BODY_TOO_LARGE_BODY, CHAT_MAX_BODY_BYTES } from '@/lib/ai/chat-pipeline/chat-body-limit';
import { readBodyWithCap } from '@/lib/http/read-body-with-cap';
import { AGENT_DISPATCH_DEPTH_HEADER } from '@/lib/ai/core/agent-dispatch-depth';
import { MESSAGE_SOURCE_AGENT, MESSAGE_SOURCE_WAKEUP } from '@pagespace/db/schema/conversations';
import { AGENT_DRIVE_TRASHED_TURN_TEXT } from '@pagespace/lib/permissions/automation-ownership';
import { agentsInTrashedDrives } from '@pagespace/lib/services/trashed-drive-workflows';
import { parseVerifiedAuthentication } from '@pagespace/lib/auth/authentication-evidence';

export const maxDuration = 300;

/**
 * A turn's text is capped at the chat pipeline's own limit (`chat-body-limit.ts`, also the
 * middleware body-clone limit) rather than the voice bridge's 256KB: this body carries a user
 * message, which may legitimately be large, and a message the public entry accepts must not be
 * one this hop refuses. The cap is what stops a caller that can sign from making us buffer an
 * arbitrary body.
 */
const bodyTooLarge = (): NextResponse => NextResponse.json(CHAT_BODY_TOO_LARGE_BODY, { status: 413 });

/** One refusal for every authentication failure — see `parseSignedAgentDispatch`. */
function refused(): NextResponse {
  return NextResponse.json({ error: 'Authentication failed' }, { status: 401 });
}

export async function POST(request: Request) {
  // Declared size FIRST, before buffering — the point of the cap is that a
  // caller who can sign cannot make us hold an arbitrary body in memory, and a
  // check that runs after `text()` has already resolved does not achieve that
  // (PR review). The public entry does the same, in the same order.
  const declaredLength = Number.parseInt(request.headers.get('content-length') || '0', 10);
  if (declaredLength > CHAT_MAX_BODY_BYTES) {
    return bodyTooLarge();
  }

  // Counted in BYTES as they arrive, and stopped at the cap: `content-length` is absent on a
  // chunked request and is in any case the caller's claim about itself.
  const rawBody = await readBodyWithCap(request, CHAT_MAX_BODY_BYTES);
  if (rawBody === null) {
    return bodyTooLarge();
  }

  const parsed = parseSignedAgentDispatch(
    request.headers.get(AGENT_DISPATCH_SIGNATURE_HEADER),
    rawBody,
  );
  if (!parsed.ok) {
    loggers.ai.warn('agent dispatch: request rejected', { reason: parsed.reason });
    return refused();
  }

  const payload = parsed.payload;

  // A DRIVE-SCOPED credential names the page it acts on. Without one there is nothing to hold its drives against, so it
  // is refused here, before anything is read. A session or a full-account token carries no such limit.
  if (payload.chatId === null && payload.allowedDriveIds.length > 0) {
    loggers.ai.warn('agent dispatch: scoped credential refused without a page', {
      conversationId: payload.conversationId,
    });
    return NextResponse.json(
      { error: 'A drive-scoped credential must name the agent it writes to.' },
      { status: 403 },
    );
  }

  // The signature proved the SERVICE. This proves nothing about the user — it
  // READS the user, live, so suspension and role changes bind on this hop rather
  // than on whenever the signer last looked.
  const auth = await loadServicePrincipal({
    userId: payload.actingUserId,
    service: 'agent-dispatch',
    allowedDriveIds: payload.allowedDriveIds,
    originatingMcpTokenId: payload.originatingMcpTokenId,
    // The dispatching credential's ceremony evidence, re-parsed rather than trusted as shaped (SEC-2/3).
    authentication: parseVerifiedAuthentication(payload.authentication, Date.now()),
  });
  if (!auth) {
    loggers.ai.warn('agent dispatch: acting user could not be resolved', {
      conversationId: payload.conversationId,
    });
    return refused();
  }

  // IDEMPOTENCE. The signature's 5-minute window bounds replay but does not
  // prevent it, and a replayed dispatch is not harmless: the user message
  // upserts on its id, but the turn would start a SECOND generation, mint a new
  // assistant message, and settle billing again (PR review).
  //
  // The payload's `messageId` is the idempotency key — it is signed, so a replay
  // necessarily carries the same one, and it is already written by the turn it
  // belongs to. If it exists, this dispatch was accepted before; answer as
  // though it succeeded rather than erroring, because from the caller's side it
  // did. Cluster-safe by construction (one shared table), unlike an in-process
  // nonce cache.
  //
  // Residual, and deliberately not papered over: two replays racing inside the
  // window can both read "absent" before either writes. Closing that needs a
  // unique-constrained claim row, which is a schema change; the signature — an
  // attacker holding the secret can sign a FRESH dispatch anyway — remains the
  // real boundary, and this removes the accidental and the cheap-replay cases.
  const alreadyDispatched = await messageRepository
    .getMessageById(payload.messageId)
    .catch(() => null);
  if (alreadyDispatched) {
    loggers.ai.warn('agent dispatch: ignoring a replayed dispatch', {
      conversationId: payload.conversationId,
      messageId: payload.messageId,
    });
    return NextResponse.json({ ok: true, replayed: true }, { status: 200 });
  }

  const chatId = payload.chatId ?? (await pageOfOwnChat(payload.actingUserId, payload.conversationId));
  if (chatId === null) {
    loggers.ai.error('agent dispatch: the chat it writes to is on no page', undefined, { conversationId: payload.conversationId });
    return NextResponse.json({ error: 'This conversation is no longer available.' }, { status: 404 });
  }

  // No person sends these turns, so none runs an agent whose drive is in the trash. Refused before the turn reserves credits.
  if ((await agentsInTrashedDrives([chatId])).size > 0) {
    return NextResponse.json({ error: AGENT_DRIVE_TRASHED_TURN_TEXT }, { status: 409 });
  }

  // Depth comes from the SIGNED payload, and the header is rebuilt from it —
  // never read off the wire here. `readAgentDispatchDepth` still does the reading
  // downstream (one parse, one clamp, unchanged), but on this path the value it
  // reads is one we authenticated, so the recursion cap cannot be reset by a
  // forged header on an internal hop.
  const pipelineRequest = new Request(request.url, {
    method: 'POST',
    headers: { [AGENT_DISPATCH_DEPTH_HEADER]: String(payload.depth) },
  });

  return dispatchChatTurn({
    request: pipelineRequest,
    auth,
    browserSessionId: payload.browserSessionId,
    body: {
      chatId,
      conversationId: payload.conversationId,
      messages: [
        {
          id: payload.messageId,
          role: 'user',
          parts: [{ type: 'text', text: payload.text }, ...(payload.wakeup?.dataParts ?? [])],
        },
      ],
    },
    // Labelled from the SIGNED payload — the only way a message gets these sources. Every dispatch that is not a
    // scheduled wakeup is a worker verb, so its text is an agent's and not the person's.
    messageSource: payload.wakeup ? MESSAGE_SOURCE_WAKEUP : MESSAGE_SOURCE_AGENT,
    // BYOK (ADR 0009): signed, so a worker keeps the key the dispatching run was on.
    ...(payload.callerKeySource ? { callerKeySource: payload.callerKeySource } : {}),
  });
}
