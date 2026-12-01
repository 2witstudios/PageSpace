import { agentMessagePath } from '@pagespace/lib/notifications/agent-message-path';

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * Where a native push tap lands (iOS/Android dispatch `push:action` into the web view with the
 * notification's `data`). Lives apart from the component so every type's route is testable.
 */
export function resolvePushDestination(data: Record<string, unknown>): string | null {
  const type = asString(data.type);
  if (!type) return null;

  if (type === 'EMAIL_VERIFICATION_REQUIRED') {
    return '/settings/account';
  }

  if (type === 'TOS_PRIVACY_UPDATED') {
    return asString(data.documentUrl) ?? '/dashboard';
  }

  if (type === 'NEW_DIRECT_MESSAGE') {
    const conversationId = asString(data.conversationId);
    return conversationId ? `/dashboard/inbox/dm/${conversationId}` : '/dashboard/inbox';
  }

  if (type === 'MENTION' || type === 'TASK_ASSIGNED') {
    const driveId = asString(data.driveId);
    const pageId = asString(data.pageId) ?? asString(data.taskListPageId);
    if (driveId && pageId) {
      const taskId = asString(data.taskId);
      return type === 'TASK_ASSIGNED' && taskId
        ? `/dashboard/${driveId}/${pageId}?task=${taskId}`
        : `/dashboard/${driveId}/${pageId}`;
    }
  }

  if (
    type === 'PAGE_SHARED' ||
    type === 'PERMISSION_GRANTED' ||
    type === 'PERMISSION_UPDATED' ||
    type === 'PERMISSION_REVOKED'
  ) {
    const driveId = asString(data.driveId);
    const pageId = asString(data.pageId);
    if (driveId && pageId) return `/dashboard/${driveId}/${pageId}`;
    if (driveId) return `/dashboard/${driveId}`;
  }

  if (
    type === 'DRIVE_INVITED' ||
    type === 'DRIVE_JOINED' ||
    type === 'DRIVE_ROLE_CHANGED'
  ) {
    const driveId = asString(data.driveId);
    if (driveId) return `/dashboard/${driveId}`;
  }

  // SLP-2.1: an agent's own message opens its conversation at that message, as the bell does.
  if (type === 'AGENT_MESSAGE') {
    return agentMessagePath(data);
  }

  if (
    type === 'CONNECTION_REQUEST' ||
    type === 'CONNECTION_ACCEPTED' ||
    type === 'CONNECTION_REJECTED'
  ) {
    return '/dashboard/connections';
  }

  return '/dashboard';
}
