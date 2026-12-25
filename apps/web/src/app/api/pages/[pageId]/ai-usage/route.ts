import { canPrincipalViewPage, getPrincipalAccessLevel } from '@/lib/auth/principal-permissions';
import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { db } from '@pagespace/db/db'
import { and, eq, desc, inArray } from '@pagespace/db/operators'
import { pages } from '@pagespace/db/schema/core'
import { conversations } from '@pagespace/db/schema/conversations';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { canAccessConversation } from '@pagespace/lib/permissions/conversation-access';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';

import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { getContextWindow } from '@pagespace/lib/monitoring/ai-monitoring';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const AUTH_OPTIONS = { allow: ['session'] as const };

/**
 * GET - Get AI usage statistics for a specific page (across all conversations)
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ pageId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) return auth.error;
    const { userId, role } = auth;
    const isAdmin = role === 'admin';

    const { pageId } = await context.params;

    // Verify the user has access to this page
    const [page] = await db
      .select()
      .from(pages)
      .where(eq(pages.id, pageId));

    if (!page) {
      return NextResponse.json({
        error: 'Page not found'
      }, { status: 404 });
    }

    // Check permissions
    const accessLevel = await getPrincipalAccessLevel(auth, pageId);
    if (!accessLevel || !accessLevel.canView) {
      return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({
        error: 'Access denied'
      }, { status: 403 }));
    }

    // Fetch all usage logs for this page
    const logs = await db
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
        // Context tracking fields
        contextSize: aiUsageLogs.contextSize,
        messageCount: aiUsageLogs.messageCount,
        wasTruncated: aiUsageLogs.wasTruncated,
      })
      .from(aiUsageLogs)
      .where(eq(aiUsageLogs.pageId, pageId))
      .orderBy(desc(aiUsageLogs.timestamp));

    // Calculate summary statistics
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

    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'ai_usage', resourceId: pageId, details: { action: 'view_ai_usage', logCount: logs.length } });

    // A call made in a conversation the viewer may not open still counts in the totals, without saying whose it was.
    const conversationIds = [...new Set(logs.flatMap((log) => (log.conversationId ? [log.conversationId] : [])))];
    const rows = conversationIds.length === 0 ? [] : await db
      .select({ id: conversations.id, userId: conversations.userId, isShared: conversations.isShared, type: conversations.type, contextId: conversations.contextId })
      .from(conversations)
      .where(and(inArray(conversations.id, conversationIds), eq(conversations.isActive, true)));
    const actor = actorFromAuth(auth);
    // Shared conversations nearly always belong to this one page: ask about each page once.
    const pageAccess = new Map<string, Promise<boolean>>();
    const getPageAccess = (_actor: AccessActor, id: string): Promise<boolean> => {
      const asked = pageAccess.get(id) ?? canPrincipalViewPage(auth, id);
      pageAccess.set(id, asked);
      return asked;
    };
    const access = await Promise.all(rows.map((row) => canAccessConversation(actor, row, { getPageAccess })));
    const openable = new Set(rows.filter((_row, i) => access[i]).map((row) => row.id));
    const named = (log: (typeof logs)[number]) =>
      log.conversationId ? openable.has(log.conversationId) : log.userId === userId;

    // Cost is for admins only
    const responseLogs = logs.map((log) => ({
      ...log,
      ...(isAdmin ? {} : { cost: null }),
      ...(named(log) ? {} : { userId: null, conversationId: null, messageId: null, error: null }),
    }));

    return NextResponse.json({
      logs: responseLogs,
      summary: {
        // Billing metrics (cumulative across all calls)
        billing: {
          totalInputTokens,
          totalOutputTokens,
          totalTokens,
          totalCost: isAdmin ? Number(totalCost.toFixed(6)) : 0,
        },

        // Context metrics (current conversation state)
        context: mostRecentLog ? {
          currentContextSize: currentContextSize,
          messagesInContext: mostRecentLog.messageCount || 0,
          contextWindowSize,
          contextUsagePercent,
          wasTruncated: mostRecentLog.wasTruncated || false,
        } : null,

        // Model info
        mostRecentModel,
        mostRecentProvider,
      },
    });
  } catch (error) {
    loggers.api.error('Error fetching page AI usage:', error as Error);
    return NextResponse.json({
      error: 'Failed to fetch AI usage'
    }, { status: 500 });
  }
}
