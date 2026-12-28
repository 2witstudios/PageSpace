import { generateText } from 'ai';
import { createAIProvider, isProviderError } from '@/lib/ai/core/provider-factory';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { AIMonitoring, discardUsageOutcome } from '@pagespace/lib/monitoring/ai-monitoring';
import type { ActionItem } from './build-document';
import type { AiOutcome } from './summary-skipped';

const SYSTEM_PROMPT =
  'Extract action items from this meeting transcript. ' +
  'Return ONLY a JSON array of objects with shape { "text": string, "assignee"?: string }. ' +
  'Include the assignee name only when it is explicitly mentioned. ' +
  'Return an empty array if there are no action items. No explanation, just JSON.';

export async function extractActionItems(
  userId: string,
  transcriptPlainText: string,
  /**
   * The destination drive the meeting page lands in (its org's model allowlists govern the call, POL-8), who the
   * usage is recorded against and the wallet the enrichment's credit hold reserved (process-webhook's payer seam on
   * that drive, SPEND-6).
   */
  billing: { driveId: string; userId: string; walletId?: string; automationRef?: string },
): Promise<AiOutcome<ActionItem[]>> {
  try {
    // BYOK (ADR 0009): the key may only be the billed person's; recorded under anyone else, the call stays managed.
    const provider = await createAIProvider(userId, {}, {
      driveId: billing.driveId,
      ...(billing.userId === userId ? {} : { keySource: { source: 'managed' } as const }),
    });
    if (isProviderError(provider)) {
      loggers.api.warn('Zoom action items: AI provider unavailable', { userId, error: provider.error });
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
      metadata: { feature: 'zoom_action_items' },
    }));

    const jsonText = result.text.trim().replace(/^```json\s*/i, '').replace(/\s*```$/, '');
    const parsed: unknown = JSON.parse(jsonText);

    if (!Array.isArray(parsed)) throw new Error('the model did not return a list');

    // Model output is untrusted: narrow every entry before reading a field.
    const items = parsed.flatMap((item: unknown): ActionItem[] => {
      if (typeof item !== 'object' || item === null) return [];
      const { text, assignee } = item as Record<string, unknown>;
      if (typeof text !== 'string' || !text.trim()) return [];
      return [{ text, ...(typeof assignee === 'string' ? { assignee } : {}) }];
    });
    // An empty list means the meeting had none. A list of anything else is not an answer.
    if (parsed.length > 0 && items.length === 0) throw new Error('the model returned no usable items');
    return { ok: true, value: items };
  } catch (err) {
    loggers.api.warn('Zoom action items: extraction failed', { error: err instanceof Error ? err.message : String(err) });
    return { ok: false, reason: 'ai_failed' };
  }
}
