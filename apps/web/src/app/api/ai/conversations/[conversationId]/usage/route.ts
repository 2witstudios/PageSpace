import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { getContextWindow } from '@pagespace/lib/monitoring/ai-monitoring';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { calculateUsageSummary, getConversationUsageLogs } from '@/lib/repositories/conversation-usage';

const AUTH_OPTIONS = { allow: ['session'] as const };

/**
 * GET the AI usage of one of the caller's own conversations, whichever agent it is with.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ conversationId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'conversation_usage', resourceId: 'get', details: { reason: 'auth_failed', method: 'GET', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const { userId, role } = auth;
    const isAdmin = role === 'admin';

    const { conversationId: id } = await context.params;

    // Verify the conversation belongs to the user
    const conversation = await conversationRepository.getOwnActiveConversation(userId, id);
    if (!conversation) {
      return NextResponse.json({
        error: 'Conversation not found'
      }, { status: 404 });
    }

    // Fetch all usage logs for this conversation
    const logs = await getConversationUsageLogs(id);

    // Calculate summary statistics (pure function)
    const summary = calculateUsageSummary(logs, getContextWindow);

    // Strip cost data from non-admin responses
    const responseLogs = isAdmin ? logs : logs.map(log => ({ ...log, cost: null }));
    const responseSummary = isAdmin
      ? summary
      : { ...summary, billing: { ...summary.billing, totalCost: 0 } };

    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'conversation_usage', resourceId: id, details: {
      action: 'view_usage',
    } });

    return NextResponse.json({
      logs: responseLogs,
      summary: responseSummary,
    });
  } catch (error) {
    loggers.api.error('Error fetching AI usage:', error as Error);
    return NextResponse.json({
      error: 'Failed to fetch AI usage'
    }, { status: 500 });
  }
}
