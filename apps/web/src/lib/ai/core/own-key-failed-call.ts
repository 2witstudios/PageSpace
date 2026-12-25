import type { LanguageModelUsage } from 'ai';
import { AIMonitoring, type AIUsageData } from '@pagespace/lib/monitoring/ai-monitoring';
import { refusedBeforeModel } from './plane-inference-fetch';

/** Who and what a call's usage is recorded under, whatever came of it. */
type RecordedCall = Omit<AIUsageData, 'inputTokens' | 'outputTokens' | 'totalTokens' | 'success' | 'holdId'>;

/**
 * Records what a failed run of model calls on the person's own key (ADR 0009) may have cost them: the rounds the model
 * answered in one row, and the call that failed in a row without tokens, unless it was refused before the model. The
 * webhook daily limit counts both (own-key-webhook-cap). `failed` is null when every call was answered and something
 * after them failed.
 *
 * Own key only, as such a row is never settled. On PageSpace's key a row would be charged, so nothing is recorded.
 */
export async function recordFailedOwnKeyCall({ call, rounds, failed }: {
  readonly call: RecordedCall;
  readonly rounds: readonly Pick<LanguageModelUsage, 'inputTokens' | 'outputTokens'>[];
  readonly failed: { readonly error: unknown } | null;
}): Promise<void> {
  if (call.keySource !== 'user_key') return;
  if (rounds.length > 0) {
    const inputTokens = rounds.reduce((sum, round) => sum + (round.inputTokens ?? 0), 0);
    const outputTokens = rounds.reduce((sum, round) => sum + (round.outputTokens ?? 0), 0);
    await AIMonitoring.trackUsage({ ...call, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, success: false });
  }
  if (failed && !refusedBeforeModel(failed.error)) {
    await AIMonitoring.trackUsage({ ...call, inputTokens: 0, outputTokens: 0, totalTokens: 0, success: false });
  }
}
