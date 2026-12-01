import { db } from '@pagespace/db/db';
import { eq, and } from '@pagespace/db/operators';
import { users, emailUnsubscribeTokens } from '@pagespace/db/schema/auth';
import { emailNotificationPreferences, emailNotificationLog } from '@pagespace/db/schema/email-notifications';
import { sendEmail, resolveAppUrl, type SendEmailOutcome } from './email-service';
import { DriveInvitationEmail } from '../email-templates/DriveInvitationEmail';
import { OrgInvitationEmail } from '../email-templates/OrgInvitationEmail';
import { DomainVerificationEmail } from '../email-templates/DomainVerificationEmail';
import { ConnectionInvitationEmail } from '../email-templates/ConnectionInvitationEmail';
import { PageShareInvitationEmail } from '../email-templates/PageShareInvitationEmail';
import { DirectMessageEmail } from '../email-templates/DirectMessageEmail';
import { ConnectionRequestEmail } from '../email-templates/ConnectionRequestEmail';
import { PageSharedEmail } from '../email-templates/PageSharedEmail';
import { CollaboratorAddedEmail } from '../email-templates/CollaboratorAddedEmail';
import { ConnectionAcceptedEmail } from '../email-templates/ConnectionAcceptedEmail';
import { ConnectionRejectedEmail } from '../email-templates/ConnectionRejectedEmail';
import { PermissionRevokedEmail } from '../email-templates/PermissionRevokedEmail';
import { PermissionUpdatedEmail } from '../email-templates/PermissionUpdatedEmail';
import { DriveJoinedEmail } from '../email-templates/DriveJoinedEmail';
import { DriveRoleChangedEmail } from '../email-templates/DriveRoleChangedEmail';
import { AgentMessageEmail } from '../email-templates/AgentMessageEmail';
import { hashToken, getTokenPrefix } from '../auth/token-utils';
import { decryptUserRow } from '../auth/user-repository';
import { decryptField } from '../encryption/field-crypto';
import { randomBytes } from 'crypto';
import type { ReactElement } from 'react';

export type NotificationType =
  | 'PERMISSION_GRANTED'
  | 'PERMISSION_REVOKED'
  | 'PERMISSION_UPDATED'
  | 'PAGE_SHARED'
  | 'DRIVE_INVITED'
  | 'DRIVE_JOINED'
  | 'DRIVE_ROLE_CHANGED'
  | 'CONNECTION_REQUEST'
  | 'CONNECTION_ACCEPTED'
  | 'CONNECTION_REJECTED'
  | 'NEW_DIRECT_MESSAGE'
  | 'EMAIL_VERIFICATION_REQUIRED'
  | 'TOS_PRIVACY_UPDATED'
  | 'MENTION'
  | 'TASK_ASSIGNED'
  // In-app only (SPEND-6): no email is sent for it, but the column type is the db enum.
  | 'AUTOMATION_SKIPPED'
  // In-app only (WAL-6e): the funder's once-per-period notice that a wallet is in debt.
  | 'WALLET_DEBT'
  | 'WALLET_CAP_ALERT'
  | 'PRODUCT_UPDATE'
  // SLP-2: an agent messaged its owner on its own (notify_user). Per-type email opt-out applies.
  | 'AGENT_MESSAGE';

interface NotificationEmailData {
  userId: string;
  notificationId?: string;
  type: NotificationType;
  metadata: Record<string, unknown>;
}

// Generate unsubscribe token for a specific user and notification type
// Uses opaque tokens stored in database (replaces JWT for P5-T5 Legacy JWT Deprecation)
// Exported so one-off broadcast scripts mint their opt-out links through the
// same token table (and therefore the same /api/notifications/unsubscribe flow)
// as the per-event notification emails.
export async function generateUnsubscribeToken(userId: string, notificationType: NotificationType): Promise<string> {
  // Generate opaque token with prefix for identification
  const token = `ps_unsub_${randomBytes(24).toString('base64url')}`;
  const tokenHash = hashToken(token);
  const tokenPrefix = getTokenPrefix(token);

  // Store in database with 365-day expiry
  await db.insert(emailUnsubscribeTokens).values({
    tokenHash,
    tokenPrefix,
    userId,
    notificationType,
    expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000), // 365 days
  });

  return token;
}

// Check if user has email notifications enabled for this type
async function isEmailNotificationEnabled(userId: string, notificationType: NotificationType): Promise<boolean> {
  try {
    const preference = await db.query.emailNotificationPreferences.findFirst({
      where: and(
        eq(emailNotificationPreferences.userId, userId),
        eq(emailNotificationPreferences.notificationType, notificationType)
      ),
    });

    // Default to enabled if no preference set
    return preference ? preference.emailEnabled : true;
  } catch (error) {
    console.error('Error checking email notification preference:', error);
    // Default to enabled on error
    return true;
  }
}

// Log email notification attempt
async function logEmailNotification(
  userId: string,
  notificationId: string | undefined,
  notificationType: NotificationType,
  recipientEmail: string,
  success: boolean,
  errorMessage?: string
): Promise<void> {
  try {
    await db.insert(emailNotificationLog).values({
      userId,
      notificationId,
      notificationType,
      recipientEmail,
      success,
      errorMessage,
    });
  } catch (error) {
    console.error('Failed to log email notification:', error);
  }
}

// Template registry
interface TemplateData {
  subject: string;
  component: ReactElement;
}

function getEmailTemplate(data: NotificationEmailData, user: { name: string; email: string }, unsubscribeUrl: string): TemplateData | null {
  const appUrl = resolveAppUrl();

  switch (data.type) {
    case 'DRIVE_INVITED':
      return {
        subject: `You've been added to ${data.metadata.driveName}`,
        component: DriveInvitationEmail({
          userName: user.name,
          inviterName: (data.metadata.inviterName as string) || 'Someone',
          driveName: (data.metadata.driveName as string) || 'a workspace',
          acceptUrl: `${appUrl}/dashboard/${data.metadata.driveId}`,
          unsubscribeUrl,
        }),
      };

    case 'NEW_DIRECT_MESSAGE':
      return {
        subject: `New message from ${data.metadata.senderName}`,
        component: DirectMessageEmail({
          userName: user.name,
          senderName: (data.metadata.senderName as string) || 'Someone',
          messagePreview: (data.metadata.messagePreview as string) || 'New message received',
          viewUrl: `${appUrl}/dashboard/dms/${data.metadata.conversationId}`,
          unsubscribeUrl,
        }),
      };

    case 'CONNECTION_REQUEST':
      return {
        subject: `${data.metadata.requesterName} wants to connect`,
        component: ConnectionRequestEmail({
          userName: user.name,
          requesterName: (data.metadata.requesterName as string) || 'Someone',
          requestMessage: data.metadata.requestMessage as string | undefined,
          viewUrl: `${appUrl}/dashboard/connections?tab=pending`,
          unsubscribeUrl,
        }),
      };

    case 'PAGE_SHARED':
      return {
        subject: `${data.metadata.sharerName} shared "${data.metadata.pageTitle}" with you`,
        component: PageSharedEmail({
          userName: user.name,
          sharerName: (data.metadata.sharerName as string) || 'Someone',
          pageTitle: (data.metadata.pageTitle as string) || 'a page',
          permissions: (data.metadata.permissionList as string[]) || ['view'],
          viewUrl: `${appUrl}/dashboard/${data.metadata.driveId}/${data.metadata.pageId}`,
          unsubscribeUrl,
        }),
      };

    case 'PERMISSION_GRANTED':
      // Check if it includes edit permission (collaborator added)
      const permissions = data.metadata.permissions as Record<string, boolean> | undefined;
      if (permissions?.canEdit) {
        return {
          subject: `You can now edit "${data.metadata.pageTitle}"`,
          component: CollaboratorAddedEmail({
            userName: user.name,
            adderName: (data.metadata.adderName as string) || 'Someone',
            pageTitle: (data.metadata.pageTitle as string) || 'a page',
            viewUrl: `${appUrl}/dashboard/${data.metadata.driveId}/${data.metadata.pageId}`,
            unsubscribeUrl,
          }),
        };
      }
      // Otherwise treat like PAGE_SHARED
      return {
        subject: `${data.metadata.sharerName} shared "${data.metadata.pageTitle}" with you`,
        component: PageSharedEmail({
          userName: user.name,
          sharerName: (data.metadata.sharerName as string) || 'Someone',
          pageTitle: (data.metadata.pageTitle as string) || 'a page',
          permissions: ['view'],
          viewUrl: `${appUrl}/dashboard/${data.metadata.driveId}/${data.metadata.pageId}`,
          unsubscribeUrl,
        }),
      };

    case 'CONNECTION_ACCEPTED':
      return {
        subject: `${data.metadata.accepterName} accepted your connection request`,
        component: ConnectionAcceptedEmail({
          userName: user.name,
          accepterName: (data.metadata.accepterName as string) || 'Someone',
          viewUrl: `${appUrl}/dashboard/connections`,
          unsubscribeUrl,
        }),
      };

    case 'CONNECTION_REJECTED':
      return {
        subject: 'Connection request declined',
        component: ConnectionRejectedEmail({
          userName: user.name,
          rejecterName: (data.metadata.rejecterName as string) || 'Someone',
          unsubscribeUrl,
        }),
      };

    case 'PERMISSION_REVOKED':
      return {
        subject: `Access removed: ${data.metadata.pageTitle}`,
        component: PermissionRevokedEmail({
          userName: user.name,
          pageTitle: (data.metadata.pageTitle as string) || 'a page',
          driveName: data.metadata.driveName as string | undefined,
          unsubscribeUrl,
        }),
      };

    case 'PERMISSION_UPDATED':
      return {
        subject: `Permissions updated: ${data.metadata.pageTitle}`,
        component: PermissionUpdatedEmail({
          userName: user.name,
          pageTitle: (data.metadata.pageTitle as string) || 'a page',
          permissions: (data.metadata.permissionList as string[]) || ['view'],
          driveName: data.metadata.driveName as string | undefined,
          viewUrl: `${appUrl}/dashboard/${data.metadata.driveId}/${data.metadata.pageId}`,
          unsubscribeUrl,
        }),
      };

    case 'DRIVE_JOINED':
      return {
        subject: `You've joined ${data.metadata.driveName}`,
        component: DriveJoinedEmail({
          userName: user.name,
          driveName: (data.metadata.driveName as string) || 'a workspace',
          role: data.metadata.role as string | undefined,
          viewUrl: `${appUrl}/dashboard/${data.metadata.driveId}`,
          unsubscribeUrl,
        }),
      };

    case 'DRIVE_ROLE_CHANGED':
      return {
        subject: `Your role in ${data.metadata.driveName} has been updated`,
        component: DriveRoleChangedEmail({
          userName: user.name,
          driveName: (data.metadata.driveName as string) || 'a workspace',
          newRole: (data.metadata.role as string) || 'member',
          viewUrl: `${appUrl}/dashboard/${data.metadata.driveId}`,
          unsubscribeUrl,
        }),
      };

    case 'AGENT_MESSAGE': {
      const agentName = (data.metadata.agentName as string) || 'Your agent';
      const messageTitle = (data.metadata.messageTitle as string) || 'A message from your agent';
      return {
        subject: stripHeaderControls(`${agentName}: ${messageTitle}`),
        component: AgentMessageEmail({
          userName: user.name,
          agentName,
          messageTitle,
          messagePreview: (data.metadata.messagePreview as string) || '',
          viewUrl: `${appUrl}${agentMessagePath(data.metadata)}`,
          unsubscribeUrl,
        }),
      };
    }

    // No per-event email, each deliberately. Listed by name so the switch is exhaustive:
    // a NEW type reaches the `never` below and fails typecheck until someone decides
    // whether it gets a template or joins this list.
    case 'EMAIL_VERIFICATION_REQUIRED':
    case 'TOS_PRIVACY_UPDATED':
    case 'MENTION':
    case 'TASK_ASSIGNED':
    case 'PRODUCT_UPDATE': // broadcast-only (email_broadcasts), never a per-event email
    case 'AUTOMATION_SKIPPED': // in-app only (SPEND-6): the drive lead's skip notice
    case 'WALLET_DEBT': // in-app only (WAL-6e): the funder's debt notice
    case 'WALLET_CAP_ALERT': // in-app only (WAL-7): the funder's 80% / 100% cap alert
      return null;

    default: {
      const unhandled: never = data.type;
      return unhandled;
    }
  }
}

/**
 * Where an AGENT_MESSAGE email opens (SLP-2.1): the agent's conversation at the message, the same
 * path the bell, the toast and a push tap open (apps/web resolve-destination). A Global Assistant
 * conversation (no agent page) opens the dashboard assistant on that conversation.
 */
export function agentMessagePath(metadata: Record<string, unknown>): string {
  const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
  const conversationId = str(metadata.conversationId);
  const messageId = str(metadata.messageId);
  const agentPageId = str(metadata.agentPageId);
  const driveId = str(metadata.driveId);
  const query = new URLSearchParams();
  if (agentPageId && driveId) {
    if (conversationId) query.set('conversationId', conversationId);
    if (messageId) query.set('messageId', messageId);
    const search = query.toString();
    return `/dashboard/${encodeURIComponent(driveId)}/${encodeURIComponent(agentPageId)}${search ? `?${search}` : ''}`;
  }
  if (conversationId) query.set('c', conversationId);
  if (messageId) query.set('messageId', messageId);
  const search = query.toString();
  return `/dashboard${search ? `?${search}` : ''}`;
}

/**
 * Strip CR/LF and other ASCII control characters from a string before
 * interpolating it into an email subject or other header. Defends against
 * header-injection attempts (e.g., "Eve\r\nBcc: attacker@evil.com").
 */
function stripHeaderControls(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/[\x00-\x1f\x7f]/g, '');
}

/**
 * Send a "you've been invited to a drive" email to a recipient who does not
 * yet hold an active session. The route mints a single-use invite token,
 * encodes it into inviteUrl pointing at the consent screen, and hands it
 * here. Errors propagate so the caller can decide whether to surface a 5xx.
 */
export async function sendPendingDriveInvitationEmail(input: {
  recipientEmail: string;
  inviterName: string;
  driveName: string;
  inviteUrl: string;
}): Promise<SendEmailOutcome> {
  const safeInviterName = stripHeaderControls(input.inviterName) || 'Someone';
  const safeDriveName = stripHeaderControls(input.driveName) || 'a workspace';

  return sendEmail({
    to: input.recipientEmail,
    subject: `${safeInviterName} invited you to ${safeDriveName} on PageSpace`,
    react: DriveInvitationEmail({
      userName: input.recipientEmail,
      inviterName: safeInviterName,
      driveName: safeDriveName,
      acceptUrl: input.inviteUrl,
    }),
  });
}

/**
 * Send an organization invitation (Spec ORG-3). Transactional: it goes to an
 * address the inviter typed, which may have no account yet. Errors propagate so
 * the route can report a failed send; the invite row stays and can be resent.
 */
export async function sendOrgInvitationEmail(input: {
  recipientEmail: string;
  inviterName: string;
  orgName: string;
  role: 'ADMIN' | 'MEMBER';
  expiresInDays: number;
  inviteUrl: string;
}): Promise<void> {
  const safeInviterName = stripHeaderControls(input.inviterName) || 'Someone';
  const safeOrgName = stripHeaderControls(input.orgName) || 'an organization';

  await sendEmail({
    to: input.recipientEmail,
    subject: `${safeInviterName} invited you to join ${safeOrgName} on PageSpace`,
    react: OrgInvitationEmail({
      userName: input.recipientEmail,
      inviterName: safeInviterName,
      orgName: safeOrgName,
      roleLabel: input.role === 'ADMIN' ? 'an Admin' : 'a Member',
      expiresInDays: input.expiresInDays,
      acceptUrl: input.inviteUrl,
    }),
  });
}

/**
 * The domain-ownership proof for a verified email domain (SEC-1), sent to one of the domain's
 * administrative mailboxes. Errors propagate so the caller can withdraw the stored token.
 */
export async function sendDomainVerificationEmail(input: {
  recipientEmail: string;
  orgName: string;
  domain: string;
  expiresInHours: number;
  verifyUrl: string;
}): Promise<void> {
  const safeOrgName = stripHeaderControls(input.orgName) || 'an organization';
  await sendEmail({
    to: input.recipientEmail,
    subject: `Verify ${input.domain} for ${safeOrgName} on PageSpace`,
    react: DomainVerificationEmail({
      orgName: safeOrgName,
      domain: input.domain,
      expiresInHours: input.expiresInHours,
      verifyUrl: input.verifyUrl,
    }),
  });
}

/**
 * Send a "someone wants to connect with you" invite email to a recipient who
 * does not yet hold a PageSpace account. Errors propagate so the caller can
 * compensating-delete the pending row on SMTP failure.
 */
export async function sendPendingConnectionInvitationEmail(input: {
  recipientEmail: string;
  inviterName: string;
  message?: string;
  inviteUrl: string;
}): Promise<SendEmailOutcome> {
  const safeInviterName = stripHeaderControls(input.inviterName) || 'Someone';

  return sendEmail({
    to: input.recipientEmail,
    subject: `${safeInviterName} wants to connect on PageSpace`,
    react: ConnectionInvitationEmail({
      recipientEmail: input.recipientEmail,
      inviterName: safeInviterName,
      message: input.message,
      acceptUrl: input.inviteUrl,
    }),
  });
}

/**
 * Send a "you've been invited to view a page" email to a recipient who does not
 * yet hold an active session. Errors propagate so the caller can compensating-delete
 * the pending row on failure.
 */
export async function sendPendingPageShareInvitationEmail(input: {
  recipientEmail: string;
  inviterName: string;
  pageTitle: string;
  driveName: string;
  permissions: string[];
  inviteUrl: string;
}): Promise<SendEmailOutcome> {
  const safeInviterName = stripHeaderControls(input.inviterName) || 'Someone';
  const safePageTitle = stripHeaderControls(input.pageTitle) || 'a document';
  const safeDriveName = stripHeaderControls(input.driveName) || 'a workspace';

  return sendEmail({
    to: input.recipientEmail,
    subject: `${safeInviterName} shared "${safePageTitle}" with you on PageSpace`,
    react: PageShareInvitationEmail({
      inviterName: safeInviterName,
      pageTitle: safePageTitle,
      driveName: safeDriveName,
      permissions: input.permissions,
      acceptUrl: input.inviteUrl,
    }),
  });
}

/**
 * Send an email notification to a user
 * Fails gracefully without throwing to avoid breaking the notification creation
 */
export async function sendNotificationEmail(data: NotificationEmailData): Promise<void> {
  try {
    // Check if user has email notifications enabled for this type
    const isEnabled = await isEmailNotificationEnabled(data.userId, data.type);
    if (!isEnabled) {
      return; // User opted out
    }

    // Get user details. Decrypt PII at the edge (GDPR #965): `user.email` is the
    // actual send-to address (ciphertext would break delivery) and `user.name`
    // greets the recipient. Legacy plaintext passes through unchanged.
    const userRow = await db.query.users.findFirst({
      where: eq(users.id, data.userId),
      columns: {
        name: true,
        email: true,
      },
    });
    const user = userRow ? await decryptUserRow(userRow) : undefined;

    if (!user?.email) {
      console.warn('Cannot send email notification: user %s has no email', String(data.userId).replace(/[\x00-\x1f\x7f-\x9f\n\r]/g, '').slice(0, 100));
      return;
    }

    // Generate unsubscribe URL
    const unsubscribeToken = await generateUnsubscribeToken(data.userId, data.type);
    const unsubscribeUrl = `${resolveAppUrl()}/api/notifications/unsubscribe/${unsubscribeToken}`;

    // Get email template
    const templateData = getEmailTemplate(data, user, unsubscribeUrl);
    if (!templateData) {
      // No email template for this notification type - that's okay
      return;
    }

    // Send email
    await sendEmail({
      to: user.email,
      subject: templateData.subject,
      react: templateData.component,
    });

    // Log success
    await logEmailNotification(
      data.userId,
      data.notificationId,
      data.type,
      user.email,
      true
    );
  } catch (error) {
    // Log failure
    const userEmail = await db.query.users.findFirst({
      where: eq(users.id, data.userId),
      columns: { email: true },
    });
    const recipientEmail = userEmail ? await decryptField(userEmail.email) : undefined;

    await logEmailNotification(
      data.userId,
      data.notificationId,
      data.type,
      recipientEmail || 'unknown',
      false,
      error instanceof Error ? error.message : 'Unknown error'
    );

    // Log to console but don't throw - we don't want to break notification creation
    console.error('Failed to send notification email:', error);
  }
}
