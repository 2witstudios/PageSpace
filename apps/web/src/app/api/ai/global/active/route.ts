import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { globalConversationRepository } from '@/lib/repositories/global-conversation-repository';
import { countRoute } from '@/lib/monitoring/conversation-use';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: false };

/**
 * GET - Get any active global conversation for the authenticated user
 * Returns the most recent conversation (by creation time) or null if none exists
 */
async function getActiveConversation(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'global_chat', resourceId: 'active', details: { reason: 'auth_failed', method: 'GET', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const userId = auth.userId;

    const conversation = await globalConversationRepository.getActiveGlobalConversation(userId);

    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'global_chat', resourceId: conversation?.id || 'none', details: {
      action: 'get_active_conversation',
    } });

    return NextResponse.json(conversation);
  } catch (error) {
    loggers.api.error('Error fetching global conversation:', error as Error);
    return NextResponse.json({
      error: 'Failed to fetch global conversation'
    }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return countRoute(request, '/api/ai/global/active', () => getActiveConversation(request));
}
