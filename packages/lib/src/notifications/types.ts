// Type definitions for the notification system with discriminated unions

// User and Drive info types
export interface UserInfo {
  id: string;
  name: string | null;
  email: string;
  image?: string | null;
  /** `users.accountType`, joined at read time so an agent actor is badged (Agent Signup Phase 2c). */
  accountType?: 'human' | 'agent' | null;
}

export interface DriveInfo {
  id: string;
  slug: string;
  name: string;
}

// Base notification structure shared by all notification types
export interface NotificationBase {
  id: string;
  userId: string;
  isRead: boolean;
  createdAt: Date;
  readAt?: Date | null;
  pageId?: string | null;
  driveId?: string | null;
  triggeredByUserId?: string | null;
  triggeredByUser?: UserInfo | null;
  drive?: DriveInfo | null;
}

// Connection-related notifications
export type ConnectionRequestNotification = NotificationBase & {
  type: 'CONNECTION_REQUEST';
  title: string;
  message: string;
  metadata: {
    connectionId: string;
    senderId: string;
    requestMessage?: string;
    actioned?: boolean;
    actionedStatus?: 'accepted' | 'rejected';
  };
};

export type ConnectionAcceptedNotification = NotificationBase & {
  type: 'CONNECTION_ACCEPTED';
  title: string;
  message: string;
  metadata: {
    connectionId: string;
    acceptedByUserId: string;
  };
};

export type ConnectionRejectedNotification = NotificationBase & {
  type: 'CONNECTION_REJECTED';
  title: string;
  message: string;
  metadata: {
    connectionId: string;
    rejectedByUserId: string;
  };
};

// Message notifications
export type NewDirectMessageNotification = NotificationBase & {
  type: 'NEW_DIRECT_MESSAGE';
  title: string;
  message: string;
  metadata: {
    conversationId: string;
    messageId: string;
    senderId: string;
    preview?: string;
  };
};

// Permission-related notifications
export type PermissionGrantedNotification = NotificationBase & {
  type: 'PERMISSION_GRANTED';
  title: string;
  message: string;
  metadata: {
    permissions: {
      canView?: boolean;
      canEdit?: boolean;
      canShare?: boolean;
      canDelete?: boolean;
    };
    pageName: string;
    driveName?: string;
  };
};

export type PermissionUpdatedNotification = NotificationBase & {
  type: 'PERMISSION_UPDATED';
  title: string;
  message: string;
  metadata: {
    permissions: {
      canView?: boolean;
      canEdit?: boolean;
      canShare?: boolean;
      canDelete?: boolean;
    };
    pageName: string;
    driveName?: string;
  };
};

export type PermissionRevokedNotification = NotificationBase & {
  type: 'PERMISSION_REVOKED';
  title: string;
  message: string;
  metadata: {
    permissions: {
      canView?: boolean;
      canEdit?: boolean;
      canShare?: boolean;
      canDelete?: boolean;
    };
    pageName: string;
    driveName?: string;
  };
};

// Page-related notifications
export type PageSharedNotification = NotificationBase & {
  type: 'PAGE_SHARED';
  title: string;
  message: string;
  metadata: {
    permissions: {
      canView?: boolean;
      canEdit?: boolean;
      canShare?: boolean;
      canDelete?: boolean;
    };
    pageName: string;
    driveName?: string;
  };
};

// Drive-related notifications
export type DriveInvitedNotification = NotificationBase & {
  type: 'DRIVE_INVITED';
  title: string;
  message: string;
  metadata: {
    driveName: string;
    role?: string;
  };
};

export type DriveJoinedNotification = NotificationBase & {
  type: 'DRIVE_JOINED';
  title: string;
  message: string;
  metadata: {
    driveName: string;
    role?: string;
  };
};

export type DriveRoleChangedNotification = NotificationBase & {
  type: 'DRIVE_ROLE_CHANGED';
  title: string;
  message: string;
  metadata: {
    driveName: string;
    role?: string;
    previousRole?: string;
  };
};

// Email verification notification
export type EmailVerificationRequiredNotification = NotificationBase & {
  type: 'EMAIL_VERIFICATION_REQUIRED';
  title: string;
  message: string;
  metadata: {
    email: string;
    settingsUrl?: string;
  };
};

// TOS/Privacy updated notification
export type TosPrivacyUpdatedNotification = NotificationBase & {
  type: 'TOS_PRIVACY_UPDATED';
  title: string;
  message: string;
  metadata: {
    documentType: 'tos' | 'privacy';
    documentUrl: string;
    updatedAt: string;
  };
};

// Mention notification - when a user is @mentioned in a page
export type MentionNotification = NotificationBase & {
  type: 'MENTION';
  title: string;
  message: string;
  metadata: {
    pageTitle: string;
    pageType: string;
    driveName?: string;
    driveSlug?: string;
    mentionerName: string;
  };
};

// Task assignment notification - when a user is assigned to a task
export type TaskAssignedNotification = NotificationBase & {
  type: 'TASK_ASSIGNED';
  title: string;
  message: string;
  metadata: {
    taskId: string;
    taskTitle: string;
    taskListPageId: string;
    taskListPageTitle: string;
    driveName?: string;
    driveSlug?: string;
    assignerName: string;
  };
};

// WAL-7: a consumer reached 80% or 100% of a cap on a wallet leg; sent to its funders
// (billing/wallet-cap-alerts). driveId is null for a seat on the org pool.
export type WalletCapAlertNotification = NotificationBase & {
  type: 'WALLET_CAP_ALERT';
  title: string;
  message: string;
  metadata: { walletId: string; consumerId: string; window: 'daily' | 'monthly'; threshold: 80 | 100 };
};

// WAL-6e: a wallet the person funds carries debt (billing/wallet-debt-notifier).
export type WalletDebtNotification = NotificationBase & {
  type: 'WALLET_DEBT';
  title: string;
  message: string;
  metadata: { walletId: string };
};

// SPEND-6: an automation in the drive the person leads was skipped (billing/automation-skip-notifier).
export type AutomationSkippedNotification = NotificationBase & {
  type: 'AUTOMATION_SKIPPED';
  title: string;
  message: string;
  metadata: { walletId: string | null; reason: string };
};

// SLP-2: an agent messaged its owner on its own (notify_user). The message is in the agent's
// conversation; the notification opens that conversation at `messageId`. `agentPageId` is null for
// a Global Assistant conversation. `messageTitle`/`messagePreview` carry the copy to the email.
export type AgentMessageNotification = NotificationBase & {
  type: 'AGENT_MESSAGE';
  title: string;
  message: string;
  metadata: {
    agentPageId: string | null;
    conversationId: string;
    messageId: string;
    agentName: string;
    driveId?: string | null;
    messageTitle?: string;
    messagePreview?: string;
  };
};

// Union of all notification types
export type Notification =
  | ConnectionRequestNotification
  | ConnectionAcceptedNotification
  | ConnectionRejectedNotification
  | NewDirectMessageNotification
  | PermissionGrantedNotification
  | PermissionUpdatedNotification
  | PermissionRevokedNotification
  | PageSharedNotification
  | DriveInvitedNotification
  | DriveJoinedNotification
  | DriveRoleChangedNotification
  | EmailVerificationRequiredNotification
  | TosPrivacyUpdatedNotification
  | MentionNotification
  | TaskAssignedNotification
  | WalletCapAlertNotification
  | WalletDebtNotification
  | AutomationSkippedNotification
  | AgentMessageNotification;

// Type for notification types
export type NotificationType = Notification['type'];

// For backward compatibility with existing code
export interface LegacyNotification extends NotificationBase {
  type: string;
  title: string;
  message: string;
  metadata?: Record<string, unknown>;
}