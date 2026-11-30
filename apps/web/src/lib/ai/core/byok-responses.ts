/**
 * The HTTP answer when a person's own OpenRouter key is switched on but cannot be used (ADR 0009 I7): a
 * refusal they can read, never a quiet run on PageSpace's key.
 */
import { NextResponse } from 'next/server';

export const BYOK_UNAVAILABLE_MESSAGE = 'Your own OpenRouter key is switched on, but this deployment cannot use it right now. PageSpace did not use its own key instead.';

export function createByokUnavailableResponse(): NextResponse {
  return NextResponse.json({ error: BYOK_UNAVAILABLE_MESSAGE, code: 'byok_unavailable' }, { status: 503 });
}

export const BYOK_KEY_MISMATCH_MESSAGE =
  'This agent runs on PageSpace\'s key here (an organization governs its content, its conversation already used PageSpace\'s key, or its model is not on OpenRouter), so it cannot answer a conversation that runs on your own OpenRouter key.';

/**
 * A dispatched worker's turn that would run on PageSpace's key while the run that dispatched it is on the person's
 * own key (ADR 0009 I6): refused, because its answer goes back to that run and may carry an org's content.
 */
export function createByokKeyMismatchResponse(): NextResponse {
  return NextResponse.json({ error: BYOK_KEY_MISMATCH_MESSAGE, code: 'byok_key_mismatch' }, { status: 409 });
}
