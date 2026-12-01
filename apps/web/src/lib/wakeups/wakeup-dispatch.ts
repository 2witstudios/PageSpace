/**
 * Deliver one wakeup turn through the standard chat pipeline.
 *
 * The cron does not run the turn in its own invocation: it signs a dispatch to
 * `POST /api/internal/agent-dispatch`, which calls `dispatchChatTurn` — the
 * same decision a browser turn reaches — so the turn is authorized, credit
 * gated, metered, persisted and broadcast exactly as a human's, and the
 * generation is server-owned (`ai_stream_sessions`) rather than tied to the
 * cron request. This returns once the pipeline ADMITTED or refused the turn.
 */

import { createId } from '@paralleldrive/cuid2';
import {
  AGENT_DISPATCH_SIGNATURE_HEADER,
  signAgentDispatch,
} from '@pagespace/lib/auth/agent-dispatch-payload';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { resolveSelfBaseUrl } from '@/lib/ai/tools/session-tools-runtime';
import type { WakeupTurn } from './wakeup-message';

export interface WakeupDispatchInput {
  actingUserId: string;
  conversationId: string;
  /** The agent page (`chatId`); null for a global-assistant conversation. */
  agentPageId: string | null;
  /** Idempotency key: a replay of the same id is answered as already delivered. */
  messageId: string;
  turn: WakeupTurn;
}

export type WakeupDispatchResult =
  | { ok: true }
  /** `status` 0 = the pipeline could not be reached. */
  | { ok: false; status: number; detail: string };

export type WakeupDispatcher = (input: WakeupDispatchInput) => Promise<WakeupDispatchResult>;

export const dispatchWakeupTurn: WakeupDispatcher = async (input) => {
  const base = resolveSelfBaseUrl();
  if (!base) {
    return { ok: false, status: 0, detail: "the app's own URL is not configured (set WEB_APP_URL)" };
  }

  const { body, signatureHeader } = signAgentDispatch({
    v: 2,
    actingUserId: input.actingUserId,
    conversationId: input.conversationId,
    chatId: input.agentPageId,
    depth: 0,
    allowedDriveIds: [],
    browserSessionId: `agent-dispatch-${createId()}`,
    messageId: input.messageId,
    text: input.turn.text,
    // Unattended: no one signed in, so the turn carries no ceremony evidence — an org
    // sign-in policy refuses it exactly as it would any automation's credential.
    authentication: null,
    wakeup: { dataParts: [{ type: input.turn.dataPart.type, data: { ...input.turn.dataPart.data } }] },
  });

  let response: Response;
  try {
    response = await fetch(`${base}/api/internal/agent-dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [AGENT_DISPATCH_SIGNATURE_HEADER]: signatureHeader },
      body,
    });
  } catch (error) {
    loggers.ai.error('agent wakeup: could not reach the chat pipeline', error instanceof Error ? error : undefined, {
      conversationId: input.conversationId,
    });
    return { ok: false, status: 0, detail: 'could not reach the chat pipeline' };
  }

  if (!response.ok) {
    let detail = `the chat pipeline answered ${response.status}`;
    try {
      const parsed = (await response.json()) as { error?: unknown };
      if (typeof parsed.error === 'string' && parsed.error.length > 0) detail = parsed.error;
    } catch {
      // The status line is the answer.
    }
    return { ok: false, status: response.status, detail };
  }

  // Admitted. The generation is server-owned; the abandoned body must not hold this connection open.
  void response.body?.cancel().catch(() => {});
  return { ok: true };
};
