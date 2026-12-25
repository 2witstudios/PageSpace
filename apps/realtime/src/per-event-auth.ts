/**
 * Per-Event Authorization
 *
 * Zero-trust principle: Room membership proves you HAD access when you joined.
 * For sensitive operations (writes), re-verify permission before allowing.
 *
 * This prevents the "revoked but still in room" attack window where a user
 * might have been kicked from the permission system but their socket
 * hasn't been kicked from the room yet.
 *
 * Stale-window analysis:
 * - Write operations (per-event auth): 0s — always hits DB directly
 * - Room joins: immediate at kick time (kick handler evicts sockets)
 */

import { getUserAccessLevel } from '@pagespace/lib/permissions/permissions';
import type { HeldSession } from '@pagespace/lib/auth/ended-sessions';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { loggers } from '@pagespace/lib/logging/logger-config';
import type { Socket } from 'socket.io';

/**
 * Events that require re-authorization before processing.
 * These are write operations that could cause data changes.
 */
export type SensitiveEventType =
  | 'document_update'
  | 'page_content_change'
  | 'page_delete'
  | 'page_move'
  | 'file_upload'
  | 'comment_create'
  | 'comment_delete'
  | 'task_create'
  | 'task_update'
  | 'task_delete';

const SENSITIVE_EVENTS = new Set<string>([
  'document_update',
  'page_content_change',
  'page_delete',
  'page_move',
  'file_upload',
  'comment_create',
  'comment_delete',
  'task_create',
  'task_update',
  'task_delete',
]);

/**
 * Check if an event type requires re-authorization
 */
export function isSensitiveEvent(eventType: string): boolean {
  return SENSITIVE_EVENTS.has(eventType);
}

interface ReauthorizeParams {
  eventType: string;
  roomType: 'page' | 'drive' | 'activity' | 'dm' | 'notification';
  resourceId: string;
}

/**
 * Determine if an event should trigger re-authorization
 */
export function shouldReauthorize(params: ReauthorizeParams): boolean {
  const { eventType, roomType } = params;

  // Activity rooms are read-only, no re-auth needed
  if (roomType === 'activity') {
    return false;
  }

  // Notification rooms are user-specific, no re-auth needed
  if (roomType === 'notification') {
    return false;
  }

  // Check if this is a sensitive event
  return isSensitiveEvent(eventType);
}

interface AuthCheckResult {
  authorized: boolean;
  reason?: string;
  accessLevel?: string | null;
}

/**
 * Re-check authorization for a sensitive event.
 * Goes directly to Postgres to verify current access.
 *
 * @param actor - The socket's credential (its user and ceremony evidence; the org sign-in policy is asked of it)
 * @param pageId - The page being accessed
 * @param requiredLevel - The minimum access level required ('view' | 'edit' | 'share' | 'delete')
 */
export async function reauthorizePageAccess(
  actor: AccessActor,
  pageId: string,
  requiredLevel: 'view' | 'edit' = 'edit'
): Promise<AuthCheckResult> {
  const { userId } = actor;
  try {
    const accessLevel = await getUserAccessLevel(actor, pageId);

    if (!accessLevel) {
      loggers.realtime.warn('Per-event auth: Access denied (no permission)', {
        userId,
        pageId,
        requiredLevel,
      });
      return {
        authorized: false,
        reason: 'No access to this page',
        accessLevel: null,
      };
    }

    // Check if access level is sufficient
    const hasRequiredAccess = requiredLevel === 'view'
      ? accessLevel.canView
      : accessLevel.canEdit;

    if (!hasRequiredAccess) {
      loggers.realtime.warn('Per-event auth: Access denied (insufficient level)', {
        userId,
        pageId,
        requiredLevel,
        actualLevel: accessLevel,
      });
      return {
        authorized: false,
        reason: `Requires ${requiredLevel} permission`,
        accessLevel: JSON.stringify(accessLevel),
      };
    }

    loggers.realtime.debug('Per-event auth: Access granted', {
      userId,
      pageId,
      requiredLevel,
    });

    return {
      authorized: true,
      accessLevel: JSON.stringify(accessLevel),
    };
  } catch (error) {
    loggers.realtime.error('Per-event auth: Error checking access', error as Error, {
      userId,
      pageId,
    });

    // Fail closed: deny access on error
    return {
      authorized: false,
      reason: 'Authorization check failed',
    };
  }
}

export interface AuthSocket extends Socket {
  data: {
    user?: {
      id: string;
      name: string;
      avatarUrl: string | null;
      /** `agent` marks a self-named AI agent account in presence (Agent Signup Phase 2b). */
      accountType?: 'human' | 'agent';
    };
    /**
     * The connecting credential as the permission layer's actor (D-OW-45): its user and the ceremony evidence the
     * socket's session carried at connect. Every join and per-event check asks the org sign-in policy of it.
     */
    actor?: AccessActor;
    /** The session the connection was made from: it closes when that one ends (./ended-sessions.ts). */
    session?: HeldSession;
  };
}

interface WithPerEventAuthOptions {
  pageIdExtractor: (payload: unknown) => string | undefined;
  requiredLevel?: 'view' | 'edit';
}

/**
 * Middleware wrapper for Socket.IO event handlers that require per-event re-authorization.
 *
 * For non-sensitive events, the handler is called directly.
 * For sensitive events, re-checks page-level permissions before allowing the handler to proceed.
 * Fails closed: if auth check errors, the event is denied.
 *
 * Socket.IO calls event listeners with (data, ack?) — the socket is NOT passed as a parameter.
 * This wrapper captures the socket via closure and returns a single-argument listener.
 *
 * Usage:
 *   socket.on('document_update', withPerEventAuth(socket, 'document_update', handler, {
 *     pageIdExtractor: (payload) => payload.pageId,
 *   }));
 */
export function withPerEventAuth(
  socket: AuthSocket,
  eventType: string,
  handler: (socket: AuthSocket, payload: unknown) => void | Promise<void>,
  options: WithPerEventAuthOptions
): (payload: unknown) => Promise<void> {
  const { pageIdExtractor, requiredLevel = 'edit' } = options;

  return async (payload: unknown) => {
    const userId = socket.data.user?.id;
    const actor = socket.data.actor;
    if (!userId || !actor) return;

    if (!isSensitiveEvent(eventType)) {
      return handler(socket, payload);
    }

    const pageId = pageIdExtractor(payload);
    if (!pageId) {
      socket.emit('error', {
        event: eventType,
        message: 'Access denied: missing resource identifier',
      });
      return;
    }

    const result = await reauthorizePageAccess(actor, pageId, requiredLevel);

    if (!result.authorized) {
      loggers.realtime.warn('Per-event auth middleware: access denied', {
        userId,
        pageId,
        eventType,
        reason: result.reason,
      });
      socket.emit('error', {
        event: eventType,
        message: `Access denied: ${result.reason}`,
      });
      return;
    }

    return handler(socket, payload);
  };
}
