import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { getContextWindow } from '@pagespace/lib/monitoring/ai-monitoring';
import {
  globalConversationRepository,
  calculateUsageSummary,
} from '@/lib/repositories/global-conversation-repository';
import { countRoute } from '@/lib/monitoring/conversation-use';

const AUTH_OPTIONS = { allow: ['session'] as const };

/**
 * GET - Get AI usage statistics for a specific conversation
 */
async function getUsage(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'global_chat_usage', resourceId: 'get', details: { reason: 'auth_failed', method: 'GET', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const { userId, role } = auth;
    const isAdmin = role === 'admin';

    const { id } = await context.params;

    // Verify the conversation belongs to the user
    const conversation = await globalConversationRepository.getConversationById(userId, id);
    if (!conversation) {
      return NextResponse.json({
        error: 'Conversation not found'
      }, { status: 404 });
    }

    // Fetch all usage logs for this conversation
    const logs = await globalConversationRepository.getUsageLogs(id);

    // Calculate summary statistics (pure function)
    const summary = calculateUsageSummary(logs, getContextWindow);

    // Strip cost data from non-admin responses
    const responseLogs = isAdmin ? logs : logs.map(log => ({ ...log, cost: null }));
    const responseSummary = isAdmin
      ? summary
      : { ...summary, billing: { ...summary.billing, totalCost: 0 } };

    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'global_chat_usage', resourceId: id, details: {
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

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return countRoute(request, '/api/ai/global/[id]/usage', () => getUsage(request, context));
}
