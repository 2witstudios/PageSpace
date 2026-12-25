import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { refuseUnlessAccountLevel } from '@/lib/auth/account-level-read';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { globalConversationRepository } from '@/lib/repositories/global-conversation-repository';
import { parseBoundedIntParam } from '@/lib/utils/query-params';
import { broadcastGlobalConversationAdded } from '@/lib/websocket/socket-utils';
import { globalChannelId } from '@pagespace/lib/ai/global-channel-id';
import { resolveTriggeredBy } from '@/lib/websocket/broadcast-triggered-by';
import { pageForNewAssistantChat } from '@/lib/conversations/new-assistant-chat';
import { callerOf, countCreated, countNotCreated, countRoute } from '@/lib/monitoring/conversation-use';

// Allow streaming responses up to 5 minutes
export const maxDuration = 300;

// Reads admit a key too, but only an account-level one: see
// refuseUnlessAccountLevel. Writes stay session only.
const AUTH_OPTIONS_READ = { allow: ['session', 'mcp'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

/**
 * GET - List conversations for the authenticated user with optional pagination
 *
 * Query Parameters:
 *   - limit (optional): Max conversations to return (default 20, max 100)
 *   - cursor (optional): Opaque token taken from a previous response's
 *     `pagination.nextCursor`. NOT a conversation id — it encodes the sort key
 *     that page ended on, so the boundary cannot shift when the underlying
 *     messages change. Always means "older than this". An unrecognised or
 *     malformed value is ignored and page one is returned.
 *   - paginated (optional): If 'true', returns paginated response format
 *
 * Without pagination (legacy): Returns array of conversations
 * With pagination: Returns { conversations: [], pagination: { hasMore, nextCursor, limit } }
 *
 * Lists the person's assistant chats and no other kind: see `isAssistantChat`
 * in the repository for what belongs.
 */
async function listConversations(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'global_chat', resourceId: 'list', details: { reason: 'auth_failed', method: 'GET', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const scopeRefusal = refuseUnlessAccountLevel(auth);
    if (scopeRefusal) {
      auditRequest(request, { eventType: 'authz.access.denied', userId: auth.userId, resourceType: 'global_chat', resourceId: 'list', details: { reason: 'token_scope_refused', method: 'GET' }, riskScore: 0.5 });
      return scopeRefusal;
    }
    const userId = auth.userId;

    const { searchParams } = new URL(request.url);
    // A key always gets the paginated shape: the bare array is a legacy of the
    // web client, and no key caller predates this route admitting keys.
    const usePagination = searchParams.get('paginated') === 'true' || auth.tokenType !== 'session';
    const limit = parseBoundedIntParam(searchParams.get('limit'), {
      defaultValue: 20,
      min: 1,
      max: 100,
    });
    const cursor = searchParams.get('cursor') || undefined;
    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'global_chat', resourceId: 'list', details: {
      action: 'list_conversations',
    } });

    if (usePagination) {
      // New paginated response format
      const result = await globalConversationRepository.listConversationsPaginated(userId, {
        limit,
        cursor,
      });

      return NextResponse.json(result);
    } else {
      // Legacy response format (array of all conversations)
      // Still supported for backward compatibility
      const userConversations = await globalConversationRepository.listConversations(userId);

      return NextResponse.json(userConversations);
    }
  } catch (error) {
    loggers.api.error('Error fetching conversations:', error as Error);
    return NextResponse.json({
      error: 'Failed to fetch conversations'
    }, { status: 500 });
  }
}

/**
 * POST - Create a new conversation
 */
async function createConversation(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'global_chat', resourceId: 'create', details: { reason: 'auth_failed', method: 'POST', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const userId = auth.userId;

    const body = await request.json();
    const { title, type, contextId } = body;
    // Where the chat goes is decided here, not by the caller. Browser tabs send `type: 'global'`.
    if ((type !== undefined && type !== 'global') || (contextId !== undefined && contextId !== null)) {
      return NextResponse.json({ error: 'type and contextId are not accepted' }, { status: 400 });
    }
    const pageId = await pageForNewAssistantChat(userId, 'conversation-route');

    const newConversation = await globalConversationRepository
      .createConversation(userId, pageId === null ? { title, type: 'global' } : { title, type: 'page', contextId: pageId })
      .catch((error: unknown) => {
        if (pageId === null) countNotCreated('conversation-route', callerOf(request));
        throw error;
      });
    // A chat on the Imago page only shows as a call that answered 200.
    if (newConversation.type === 'global') countCreated('conversation-route', callerOf(request));

    auditRequest(request, { eventType: 'data.write', userId, resourceType: 'global_chat', resourceId: newConversation.id, details: {
      action: 'create_conversation',
    } });

    void resolveTriggeredBy(userId, request).then((triggeredBy) =>
      broadcastGlobalConversationAdded(globalChannelId(userId), {
        conversation: {
          id: newConversation.id,
          title: newConversation.title ?? '',
          type: newConversation.type,
          createdAt: new Date(newConversation.createdAt).toISOString(),
        },
        triggeredBy,
      })
    ).catch(() => {});

    return NextResponse.json(newConversation);
  } catch (error) {
    loggers.api.error('Error creating conversation:', error as Error);
    return NextResponse.json({
      error: 'Failed to create conversation'
    }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return countRoute(request, '/api/ai/global', () => listConversations(request));
}

export async function POST(request: Request) {
  return countRoute(request, '/api/ai/global', () => createConversation(request));
}
