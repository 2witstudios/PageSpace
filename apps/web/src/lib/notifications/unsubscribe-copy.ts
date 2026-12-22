/** Human labels for each emailable notification type, shared by /unsubscribe and /unsubscribe-success. */
export const NOTIFICATION_TYPE_LABELS: Readonly<Record<string, string>> = {
  PERMISSION_GRANTED: 'Collaborator Added',
  PERMISSION_REVOKED: 'Permission Revoked',
  PERMISSION_UPDATED: 'Permission Updated',
  PAGE_SHARED: 'Page Shared',
  DRIVE_INVITED: 'Workspace Additions',
  DRIVE_JOINED: 'Drive Joined',
  DRIVE_ROLE_CHANGED: 'Drive Role Changed',
  CONNECTION_REQUEST: 'Connection Requests',
  CONNECTION_ACCEPTED: 'Connection Accepted',
  CONNECTION_REJECTED: 'Connection Rejected',
  NEW_DIRECT_MESSAGE: 'Direct Messages',
  PRODUCT_UPDATE: 'Product Updates',
  AGENT_MESSAGE: 'Agent Messages',
};

/**
 * Where "manage preferences" links point: Imago's account page where this deployment serves
 * Imago (the runtime IMAGO_ENABLED, read by the caller on the server), classic's otherwise.
 */
export function getNotificationPreferencesHref(imagoServed: boolean): string {
  return imagoServed ? '/imago/account/notifications' : '/settings/notifications';
}
