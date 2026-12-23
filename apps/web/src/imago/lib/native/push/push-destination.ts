import { agentMessageImagoPath } from '@pagespace/lib/notifications/agent-message-path';

/**
 * Where a push tap opens: an Imago route (basePath-relative, for Imago's router), or a page
 * outside Imago (a legal document, root-relative) that needs a full navigation.
 */
export type PushDestination =
  | { readonly kind: 'route'; readonly href: string }
  | { readonly kind: 'page'; readonly href: string };

const HOME: PushDestination = { kind: 'route', href: '/' };

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);
const route = (href: string): PushDestination => ({ kind: 'route', href });
const enc = encodeURIComponent;

/** A same-origin path (`/terms`), never another origin or a protocol-relative `//host`. */
const isSiteRelative = (href: string): boolean => href.startsWith('/') && !href.startsWith('//');

/**
 * Imago's twin of classic's resolve-push-destination (apps/web/src/lib/notifications): the native
 * shell dispatches `push:action` with the notification's `data`, and each type opens the screen
 * the bell opens for it (notificationDestination) instead of classic's /dashboard routes. Null when the
 * push names no type.
 */
export function resolvePushDestination(data: Record<string, unknown>): PushDestination | null {
  const type = str(data.type);
  if (!type) return null;

  if (type === 'EMAIL_VERIFICATION_REQUIRED') return route('/account/account');

  if (type === 'TOS_PRIVACY_UPDATED') {
    const documentUrl = str(data.documentUrl);
    return documentUrl !== undefined && isSiteRelative(documentUrl) ? { kind: 'page', href: documentUrl } : HOME;
  }

  // A cap alert or a debt notice opens the wallet it is about: its drive's, or (a seat or pool) your own.
  if (type === 'WALLET_CAP_ALERT' || type === 'WALLET_DEBT') {
    const driveId = str(data.driveId);
    return route(driveId ? `/${enc(driveId)}/settings/wallet` : '/account/wallets');
  }

  // A skipped automation opens the drive's workflows, where the run says why.
  if (type === 'AUTOMATION_SKIPPED') {
    const driveId = str(data.driveId);
    if (driveId) return route(`/${enc(driveId)}/workflows/view`);
  }

  if (type === 'NEW_DIRECT_MESSAGE') {
    const conversationId = str(data.conversationId);
    return route(conversationId ? `/dm/${enc(conversationId)}` : '/dm');
  }

  if (type === 'MENTION' || type === 'TASK_ASSIGNED') {
    const pageId = str(data.pageId) ?? str(data.taskListPageId);
    if (pageId) return route(`/p/${enc(pageId)}`);
  }

  if (type === 'PAGE_SHARED' || type === 'PERMISSION_GRANTED' || type === 'PERMISSION_UPDATED' || type === 'PERMISSION_REVOKED') {
    const pageId = str(data.pageId);
    if (pageId) return route(`/p/${enc(pageId)}`);
    const driveId = str(data.driveId);
    if (driveId) return route(`/${enc(driveId)}`);
  }

  if (type === 'DRIVE_INVITED' || type === 'DRIVE_JOINED' || type === 'DRIVE_ROLE_CHANGED') {
    const driveId = str(data.driveId);
    if (driveId) return route(`/${enc(driveId)}`);
  }

  // An agent's message opens its page at the message; a Global Assistant one opens Imago's home.
  if (type === 'AGENT_MESSAGE') return route(agentMessageImagoPath(data));

  if (type === 'CONNECTION_REQUEST' || type === 'CONNECTION_ACCEPTED' || type === 'CONNECTION_REJECTED') {
    return route('/account/connections');
  }

  return HOME;
}
