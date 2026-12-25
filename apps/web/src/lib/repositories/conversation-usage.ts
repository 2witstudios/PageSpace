/** What a conversation has used: its usage logs, and the totals shown from them. */

import { db } from '@pagespace/db/db';
import { desc, eq } from '@pagespace/db/operators';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';

export interface UsageLog {
  id: string;
  timestamp: Date | null;
  userId: string | null;
  provider: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cost: number | null;
  conversationId: string | null;
  messageId: string | null;
  pageId: string | null;
  driveId: string | null;
  success: boolean | null;
  error: string | null;
  contextSize: number | null;
  messageCount: number | null;
  wasTruncated: boolean | null;
}

export interface UsageSummary {
  billing: {
    totalInputTokens: number;
    totalOutputTokens: number;
    totalTokens: number;
    totalCost: number;
  };
  context: {
    currentContextSize: number;
    messagesInContext: number;
    contextWindowSize: number;
    contextUsagePercent: number;
    wasTruncated: boolean;
  } | null;
  mostRecentModel: string | null;
  mostRecentProvider: string | null;
}

/**
 * Pure function: Calculate usage summary from logs
 * @param logs - Usage logs, must be sorted by timestamp descending (most recent first)
 * @param getContextWindow - Callback to get context window size for a given model
 * @returns Aggregated usage summary with billing, context info, and most recent model/provider
 */
export function calculateUsageSummary(
  logs: UsageLog[],
  getContextWindow: (model: string) => number
): UsageSummary {
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalTokens = 0;
  let totalCost = 0;
  let mostRecentModel: string | null = null;
  let mostRecentProvider: string | null = null;

  for (const log of logs) {
    totalInputTokens += log.inputTokens || 0;
    totalOutputTokens += log.outputTokens || 0;
    totalTokens += log.totalTokens || 0;
    totalCost += log.cost || 0;
  }

  // Get most recent model/provider from the first log (most recent due to desc order)
  if (logs.length > 0) {
    mostRecentModel = logs[0].model;
    mostRecentProvider = logs[0].provider;
  }

  // Get context metrics from most recent log (current conversation state)
  const mostRecentLog = logs[0];
  const contextWindowSize = mostRecentModel ? getContextWindow(mostRecentModel) : 200000;
  const currentContextSize = mostRecentLog?.contextSize || 0;
  const contextUsagePercent = currentContextSize > 0 && contextWindowSize > 0
    ? Math.round((currentContextSize / contextWindowSize) * 100)
    : 0;

  return {
    billing: {
      totalInputTokens,
      totalOutputTokens,
      totalTokens,
      totalCost: Number(totalCost.toFixed(6)),
    },
    context: mostRecentLog ? {
      currentContextSize,
      messagesInContext: mostRecentLog.messageCount || 0,
      contextWindowSize,
      contextUsagePercent,
      wasTruncated: mostRecentLog.wasTruncated || false,
    } : null,
    mostRecentModel,
    mostRecentProvider,
  };
}

/** The conversation's usage logs, newest first. */
export async function getConversationUsageLogs(conversationId: string): Promise<UsageLog[]> {
  return db
    .select({
      id: aiUsageLogs.id,
      timestamp: aiUsageLogs.timestamp,
      userId: aiUsageLogs.userId,
      provider: aiUsageLogs.provider,
      model: aiUsageLogs.model,
      inputTokens: aiUsageLogs.inputTokens,
      outputTokens: aiUsageLogs.outputTokens,
      totalTokens: aiUsageLogs.totalTokens,
      cost: aiUsageLogs.cost,
      conversationId: aiUsageLogs.conversationId,
      messageId: aiUsageLogs.messageId,
      pageId: aiUsageLogs.pageId,
      driveId: aiUsageLogs.driveId,
      success: aiUsageLogs.success,
      error: aiUsageLogs.error,
      contextSize: aiUsageLogs.contextSize,
      messageCount: aiUsageLogs.messageCount,
      wasTruncated: aiUsageLogs.wasTruncated,
    })
    .from(aiUsageLogs)
    .where(eq(aiUsageLogs.conversationId, conversationId))
    .orderBy(desc(aiUsageLogs.timestamp));
}
