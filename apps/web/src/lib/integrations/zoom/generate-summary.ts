import { generateText } from 'ai';
import { createAIProvider, isProviderError } from '@/lib/ai/core/provider-factory';
import type { AiOutcome } from './summary-skipped';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { AIMonitoring, discardUsageOutcome } from '@pagespace/lib/monitoring/ai-monitoring';

const SYSTEM_PROMPT =
  'Summarize this meeting transcript in 3–5 bullet points. Focus on decisions made and key outcomes. Be concise.';

export async function generateTranscriptSummary(
  userId: string,
  transcriptPlainText: string,
  /**
   * The destination drive the meeting page lands in (its org's model allowlists govern the call, POL-8), who the
   * usage is recorded against and the wallet the enrichment's credit hold reserved (process-webhook's payer seam on
   * that drive, SPEND-6).
   */
  billing: { driveId: string; userId: string; walletId?: string; automationRef?: string },
): Promise<AiOutcome<string>> {
  try {
    // BYOK (ADR 0009): the key may only be the billed person's; recorded under anyone else, the call stays managed.
    const provider = await createAIProvider(userId, {}, {
      driveId: billing.driveId,
      ...(billing.userId === userId ? {} : { keySource: { source: 'managed' } as const }),
    });
    if (isProviderError(provider)) {
      loggers.api.warn('Zoom summary: AI provider unavailable', { userId, error: provider.error });
      return { ok: false, reason: 'no_model' };
    }

    const result = await generateText({
      model: provider.model,
      system: SYSTEM_PROMPT,
      prompt: transcriptPlainText,
      maxOutputTokens: 512,
    });

    discardUsageOutcome(AIMonitoring.trackUsage({
      keySource: provider.keySource,
      userId: billing.userId,
      provider: provider.provider,
      model: provider.modelName,
      source: 'integration',
      inputTokens: result.usage?.inputTokens,
      outputTokens: result.usage?.outputTokens,
      totalTokens: result.usage
        ? (result.usage.inputTokens ?? 0) + (result.usage.outputTokens ?? 0)
        : undefined,
      success: true,
      walletId: billing.walletId,
      automationRef: billing.automationRef,
      metadata: { feature: 'zoom_summary' },
    }));

    const summary = result.text.trim();
    if (summary) return { ok: true, value: summary };
    loggers.api.warn('Zoom summary: the model returned no text', { userId, finishReason: result.finishReason });
    return { ok: false, reason: 'ai_failed' };
  } catch (err) {
    loggers.api.warn('Zoom summary: generation failed', { error: err instanceof Error ? err.message : String(err) });
    return { ok: false, reason: 'ai_failed' };
  }
}
