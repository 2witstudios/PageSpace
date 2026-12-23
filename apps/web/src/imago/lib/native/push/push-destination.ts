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

const SITE = 'https://site.invalid';

/** A same-origin path (`/terms`), never another origin; `//host` and `/\host` both name one. */
const isSiteRelative = (href: string): boolean => {
  if (!href.startsWith('/')) return false;
  try {
    return new URL(href, SITE).origin === SITE;
  } catch {
    return false;
  }
};

/**
 * The screen a notification is about, from its type, its page and drive and its metadata; null when
 * it names none. The one answer for the bell, the notifications page, a card, a banner and a push tap.
 */
export function screenFor(data: Record<string, unknown>): PushDestination | null {
  const type = str(data.type);
  const driveId = str(data.driveId);

  if (type === 'EMAIL_VERIFICATION_REQUIRED') return route('/account/account');

  if (type === 'TOS_PRIVACY_UPDATED') {
    const documentUrl = str(data.documentUrl);
    return documentUrl !== undefined && isSiteRelative(documentUrl) ? { kind: 'page', href: documentUrl } : null;
  }

  // A cap alert or a debt notice opens the wallet it is about: its drive's, or (a seat or pool) your own.
  if (type === 'WALLET_CAP_ALERT' || type === 'WALLET_DEBT') {
    return route(driveId ? `/${enc(driveId)}/settings/wallet` : '/account/wallets');
  }

  // A skipped automation opens the drive's workflows, where the run says why.
  if (type === 'AUTOMATION_SKIPPED' && driveId) return route(`/${enc(driveId)}/workflows/view`);

  if (type === 'NEW_DIRECT_MESSAGE') {
    const conversationId = str(data.conversationId);
    return route(conversationId ? `/dm/${enc(conversationId)}` : '/dm');
  }

  // An agent's message opens its page at the message; a Global Assistant one opens its conversation.
  if (type === 'AGENT_MESSAGE') return route(agentMessageImagoPath(data));

  if (type === 'CONNECTION_REQUEST' || type === 'CONNECTION_ACCEPTED' || type === 'CONNECTION_REJECTED') {
    return route('/account/connections');
  }

  // Everything else is about a page (a mention, a task, a share, a permission) or its drive.
  const pageId = str(data.pageId) ?? str(data.taskListPageId);
  if (pageId) return route(`/p/${enc(pageId)}`);
  return driveId ? route(`/${enc(driveId)}`) : null;
}

/**
 * Where a push tap opens. Imago's twin of classic's resolve-push-destination
 * (apps/web/src/lib/notifications): the native shell dispatches `push:action` with the
 * notification's `data`. Home when it names no screen, so a tap always opens the app somewhere;
 * null when the push names no type.
 */
export const resolvePushDestination = (data: Record<string, unknown>): PushDestination | null =>
  str(data.type) === undefined ? null : screenFor(data) ?? HOME;
