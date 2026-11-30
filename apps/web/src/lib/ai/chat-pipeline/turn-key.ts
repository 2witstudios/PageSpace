/**
 * BYOK (ADR 0009): whose key a chat turn runs on — the one decision both turn strategies (page, global) make before
 * their credit gate, so they cannot drift apart.
 *
 * - A solo /help runs no model: PageSpace's key, and nothing to decide (nor a credential plane to need).
 * - A dispatched worker keeps the key its dispatching run was on: on PageSpace's key it stays there (its message may
 *   carry an org's content); on the person's key it must run there too, or it is refused (409), because its answer
 *   goes back to that run.
 * - Otherwise the call's own decision (`resolve`), refused (503) when the person's key cannot be used.
 *
 * A turn on PageSpace's key marks its conversation here (I10), before the turn saves anything.
 */
import type { NextResponse } from 'next/server';
import { markManagedConversation, type ModelKeyDecision, type ModelKeySource } from '@/lib/ai/core/model-key-source';
import { createByokKeyMismatchResponse, createByokUnavailableResponse } from '@/lib/ai/core/byok-responses';

export async function decideTurnKey(input: {
  readonly soloHelp: boolean;
  readonly callerKeySource: ModelKeySource | undefined;
  readonly conversationId: string | null | undefined;
  readonly resolve: () => Promise<ModelKeyDecision>;
}): Promise<{ readonly source: ModelKeySource } | { readonly refusal: NextResponse }> {
  if (input.soloHelp) return { source: 'managed' };
  const decision: ModelKeyDecision = input.callerKeySource === 'managed' ? { source: 'managed' } : await input.resolve();
  if (decision.source === 'refused') return { refusal: createByokUnavailableResponse() };
  if (input.callerKeySource === 'user_key' && decision.source !== 'user_key') return { refusal: createByokKeyMismatchResponse() };
  if (decision.source === 'managed') await markManagedConversation(input.conversationId);
  return { source: decision.source };
}
