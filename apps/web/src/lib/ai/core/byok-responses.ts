/**
 * The HTTP answer when a person's own OpenRouter key is switched on but cannot be used (ADR 0009 I7): a
 * refusal they can read, never a quiet run on PageSpace's key.
 */
import { NextResponse } from 'next/server';

export const BYOK_UNAVAILABLE_MESSAGE = 'Your own OpenRouter key is switched on, but this deployment cannot use it right now. PageSpace did not use its own key instead.';

export function createByokUnavailableResponse(): NextResponse {
  return NextResponse.json({ error: BYOK_UNAVAILABLE_MESSAGE, code: 'byok_unavailable' }, { status: 503 });
}
