import { MAGIC_LINK_EXPIRY_MINUTES } from '../../auth/magic-link-constants';
import { isGuestRole } from '../../permissions/guest-role';
import type {
  AcceptancePorts,
  ConnectionAcceptancePorts,
  MagicLinkPorts,
  PageAcceptancePorts,
  RevokePorts,
} from './ports';
import type {
  AcceptConnectionInviteResult,
  AcceptedConnectionData,
  AcceptedInviteData,
  AcceptedPageInviteData,
  AcceptInviteInput,
  AcceptInviteResult,
  AcceptPageInviteResult,
  RequestMagicLinkInput,
  RequestMagicLinkResult,
  RevokePendingInviteInput,
  RevokePendingInviteResult,
} from './types';
import {
  validateInviteForUser,
  validateMagicLinkRequest,
  validatePendingInviteForUser,
  validateRevokeRequest,
} from './validators';

// Defense-in-depth wrapper. Adapter contract is "ports never throw"; this
// guard ensures a buggy adapter cannot reverse a successful membership write
// (consume already committed) by surfacing a side-effect failure as a 500.
const swallow = async (op: () => unknown | Promise<unknown>): Promise<void> => {
  try {
    await op();
  } catch {
    // Adapter is responsible for logging. Pipe stays pure.
  }
};

/**
 * Shared post-acceptance fanout. Routes that add a user to a drive (invite
 * acceptance via either pipe, or OWNER/ADMIN direct-add via members/invite)
 * MUST go through this helper so a future 5th side-effect port can never be
 * silently dropped on one path.
 */
export const emitAcceptanceSideEffects = async (
  ports: AcceptancePorts,
  data: AcceptedInviteData,
  permissionsGranted = 0,
): Promise<void> => {
  await swallow(() => ports.broadcastMemberAdded(data));
  await swallow(() => ports.notifyMemberAdded(data));
  await swallow(() => ports.trackInviteMember({ ...data, permissionsGranted }));
  await swallow(() => ports.auditPermissionGranted(data));
};

export const emitPageAcceptanceSideEffects = async (
  ports: PageAcceptancePorts,
  data: AcceptedPageInviteData,
): Promise<void> => {
  await swallow(() => ports.broadcastPagePermissionGranted(data));
  await swallow(() => ports.notifyPagePermissionGranted(data));
  await swallow(() => ports.auditPagePermissionGranted(data));
};

export const emitConnectionAcceptanceSideEffects = async (
  ports: ConnectionAcceptancePorts,
  data: AcceptedConnectionData,
): Promise<void> => {
  await swallow(() => ports.broadcastConnectionRequested(data));
  await swallow(() => ports.notifyConnectionRequested(data));
  await swallow(() => ports.auditConnectionRequested(data));
};

export const acceptInviteForExistingUser =
  (ports: AcceptancePorts) =>
  async (input: AcceptInviteInput): Promise<AcceptInviteResult> => {
    const invite = await ports.loadInvite({ token: input.token });
    if (!invite) return { ok: false, error: 'TOKEN_NOT_FOUND' };

    const validated = validateInviteForUser({
      invite,
      userEmail: input.userEmail,
      suspendedAt: input.suspendedAt,
      now: input.now,
    });
    if (!validated.ok) return validated;

    const existing = await ports.findExistingMembership({
      driveId: invite.driveId,
      userId: input.userId,
    });
    // A GUEST row (redeemed page share link) is not a membership: the invite
    // upgrades it to the invited role rather than bouncing as ALREADY_MEMBER.
    if (existing && existing.acceptedAt !== null && !isGuestRole(existing.role)) {
      return { ok: false, error: 'ALREADY_MEMBER' };
    }

    const consumed = await ports.consumeInviteAndCreateMember({
      invite,
      userId: input.userId,
      now: input.now,
    });
    if (!consumed.ok) return { ok: false, error: consumed.reason };

    const data: AcceptedInviteData = {
      inviteId: invite.id,
      inviteEmail: invite.email,
      memberId: consumed.memberId,
      driveId: invite.driveId,
      driveName: invite.driveName,
      role: invite.role,
      customRoleId: invite.customRoleId,
      invitedUserId: input.userId,
      inviterUserId: invite.invitedBy,
    };

    await emitAcceptanceSideEffects(ports, data);

    return { ok: true, data };
  };

export const revokePendingInvite =
  (ports: RevokePorts) =>
  async (input: RevokePendingInviteInput): Promise<RevokePendingInviteResult> => {
    const [invite, actorRole] = await Promise.all([
      ports.loadPendingInviteForDrive({
        inviteId: input.inviteId,
        driveId: input.driveId,
      }),
      ports.findActorDriveRole({
        driveId: input.driveId,
        actorId: input.actorId,
      }),
    ]);

    const validated = validateRevokeRequest({
      invite,
      requestedDriveId: input.driveId,
      actorRole,
    });
    if (!validated.ok) return validated;

    await ports.deletePendingInviteForDrive({
      inviteId: validated.data.id,
      driveId: validated.data.driveId,
    });
    await swallow(() =>
      ports.auditPermissionRevoked({
        inviteId: validated.data.id,
        driveId: validated.data.driveId,
        actorId: input.actorId,
        targetEmail: validated.data.email,
        role: validated.data.role,
      }),
    );

    return {
      ok: true,
      data: {
        inviteId: validated.data.id,
        driveId: validated.data.driveId,
        email: validated.data.email,
        role: validated.data.role,
      },
    };
  };

export const requestMagicLink =
  (ports: MagicLinkPorts) =>
  async (input: RequestMagicLinkInput): Promise<RequestMagicLinkResult> => {
    const user = await ports.loadUserByEmail({ email: input.email });
    const validated = validateMagicLinkRequest({ user });
    if (!validated.ok) return validated;

    // Auto-create on unknown email is what makes magic-link a unified
    // signin/signup flow. The click on the link in the inbox proves email
    // control; the ToS checkbox at form-submit time is the legal consent.
    // Together they're the full zero-trust chain — refuse to create the row
    // without affirmative ToS acceptance.
    let userId: string;
    if (validated.data === null) {
      if (!input.tosAccepted) {
        return { ok: false, error: 'TOS_REQUIRED' };
      }
      const created = await ports.createUserAccount({
        email: input.email,
        tosAcceptedAt: input.now,
      });
      userId = created.id;
    } else {
      userId = validated.data.id;
    }

    const expiryMinutes = input.expiryMinutes ?? MAGIC_LINK_EXPIRY_MINUTES;
    const expiresAt = new Date(input.now.getTime() + expiryMinutes * 60_000);

    const { token } = await ports.createTokenAndPersist({
      userId,
      expiresAt,
      ...(input.platform !== undefined && { platform: input.platform }),
      ...(input.deviceId !== undefined && { deviceId: input.deviceId }),
      ...(input.deviceName !== undefined && { deviceName: input.deviceName }),
      ...(input.inviteToken !== undefined && { inviteToken: input.inviteToken }),
    });

    // When an invite is bound, the verify route computes the post-auth
    // redirect from invite data and consumes the invite atomically. Forwarding
    // `next` in that case would let a stale URL param override the invite
    // landing target, so drop it.
    await ports.sendMagicLinkEmail({
      email: input.email,
      token,
      ...(input.next !== undefined && input.inviteToken === undefined && { next: input.next }),
      ...(input.platform !== undefined && { platform: input.platform }),
      ...(input.deviceId !== undefined && { deviceId: input.deviceId }),
    });

    return { ok: true, data: undefined };
  };

export const acceptInviteForNewUser =
  (ports: AcceptancePorts) =>
  async (input: AcceptInviteInput): Promise<AcceptInviteResult> => {
    const invite = await ports.loadInvite({ token: input.token });
    if (!invite) return { ok: false, error: 'TOKEN_NOT_FOUND' };

    const validated = validateInviteForUser({
      invite,
      userEmail: input.userEmail,
      suspendedAt: input.suspendedAt,
      now: input.now,
    });
    if (!validated.ok) return validated;

    const consumed = await ports.consumeInviteAndCreateMember({
      invite,
      userId: input.userId,
      now: input.now,
    });
    if (!consumed.ok) return { ok: false, error: consumed.reason };

    const data: AcceptedInviteData = {
      inviteId: invite.id,
      inviteEmail: invite.email,
      memberId: consumed.memberId,
      driveId: invite.driveId,
      driveName: invite.driveName,
      role: invite.role,
      customRoleId: invite.customRoleId,
      invitedUserId: input.userId,
      inviterUserId: invite.invitedBy,
    };

    await emitAcceptanceSideEffects(ports, data);

    return { ok: true, data };
  };

// --- Page-share-by-email --------------------------------------------------

const buildPageAcceptedData = (input: {
  invite: import('./types').PageInvite;
  userId: string;
  memberId: string | null;
}): AcceptedPageInviteData => ({
  inviteId: input.invite.id,
  inviteEmail: input.invite.email,
  pageId: input.invite.pageId,
  pageTitle: input.invite.pageTitle,
  driveId: input.invite.driveId,
  driveName: input.invite.driveName,
  permissions: input.invite.permissions,
  memberId: input.memberId,
  invitedUserId: input.userId,
  inviterUserId: input.invite.invitedBy,
});

export const acceptPageInviteForExistingUser =
  (ports: PageAcceptancePorts) =>
  async (input: AcceptInviteInput): Promise<AcceptPageInviteResult> => {
    const invite = await ports.loadInvite({ token: input.token });
    if (!invite) return { ok: false, error: 'TOKEN_NOT_FOUND' };

    const validated = validatePendingInviteForUser({
      invite,
      userEmail: input.userEmail,
      suspendedAt: input.suspendedAt,
      now: input.now,
    });
    if (!validated.ok) return validated;

    const existing = await ports.findExistingPagePermission({
      pageId: invite.pageId,
      userId: input.userId,
    });
    if (existing) {
      return { ok: false, error: 'ALREADY_HAS_PERMISSION' };
    }

    const consumed = await ports.consumeInviteAndGrantPage({
      invite,
      userId: input.userId,
      now: input.now,
    });
    if (!consumed.ok) return { ok: false, error: consumed.reason };

    const data = buildPageAcceptedData({
      invite,
      userId: input.userId,
      memberId: consumed.memberId,
    });

    await emitPageAcceptanceSideEffects(ports, data);

    return { ok: true, data };
  };

export const acceptPageInviteForNewUser =
  (ports: PageAcceptancePorts) =>
  async (input: AcceptInviteInput): Promise<AcceptPageInviteResult> => {
    const invite = await ports.loadInvite({ token: input.token });
    if (!invite) return { ok: false, error: 'TOKEN_NOT_FOUND' };

    const validated = validatePendingInviteForUser({
      invite,
      userEmail: input.userEmail,
      suspendedAt: input.suspendedAt,
      now: input.now,
    });
    if (!validated.ok) return validated;

    const consumed = await ports.consumeInviteAndGrantPage({
      invite,
      userId: input.userId,
      now: input.now,
    });
    if (!consumed.ok) return { ok: false, error: consumed.reason };

    const data = buildPageAcceptedData({
      invite,
      userId: input.userId,
      memberId: consumed.memberId,
    });

    await emitPageAcceptanceSideEffects(ports, data);

    return { ok: true, data };
  };

// --- Connection-by-email --------------------------------------------------

const buildConnectionAcceptedData = (input: {
  invite: import('./types').ConnectionInvite;
  userId: string;
  connectionId: string;
  status: 'PENDING' | 'ACCEPTED';
}): AcceptedConnectionData => ({
  inviteId: input.invite.id,
  inviteEmail: input.invite.email,
  connectionId: input.connectionId,
  status: input.status,
  invitedUserId: input.userId,
  inviterUserId: input.invite.invitedBy,
});

export const acceptConnectionInviteForExistingUser =
  (ports: ConnectionAcceptancePorts) =>
  async (input: AcceptInviteInput): Promise<AcceptConnectionInviteResult> => {
    const invite = await ports.loadInvite({ token: input.token });
    if (!invite) return { ok: false, error: 'TOKEN_NOT_FOUND' };

    const validated = validatePendingInviteForUser({
      invite,
      userEmail: input.userEmail,
      suspendedAt: input.suspendedAt,
      now: input.now,
    });
    if (!validated.ok) return validated;

    const existing = await ports.findExistingConnection({
      userId: input.userId,
      inviterId: invite.invitedBy,
    });
    if (existing) {
      // A block reads as an invite that is gone, so the refusal does not reveal it.
      return { ok: false, error: existing.status === 'BLOCKED' ? 'TOKEN_NOT_FOUND' : 'ALREADY_CONNECTED' };
    }

    const consumed = await ports.consumeInviteAndCreateConnection({
      invite,
      userId: input.userId,
      now: input.now,
    });
    if (!consumed.ok) return { ok: false, error: consumed.reason };

    const data = buildConnectionAcceptedData({
      invite,
      userId: input.userId,
      connectionId: consumed.connectionId,
      status: consumed.status,
    });

    await emitConnectionAcceptanceSideEffects(ports, data);

    return { ok: true, data };
  };

export const acceptConnectionInviteForNewUser =
  (ports: ConnectionAcceptancePorts) =>
  async (input: AcceptInviteInput): Promise<AcceptConnectionInviteResult> => {
    const invite = await ports.loadInvite({ token: input.token });
    if (!invite) return { ok: false, error: 'TOKEN_NOT_FOUND' };

    const validated = validatePendingInviteForUser({
      invite,
      userEmail: input.userEmail,
      suspendedAt: input.suspendedAt,
      now: input.now,
    });
    if (!validated.ok) return validated;

    const consumed = await ports.consumeInviteAndCreateConnection({
      invite,
      userId: input.userId,
      now: input.now,
    });
    if (!consumed.ok) return { ok: false, error: consumed.reason };

    const data = buildConnectionAcceptedData({
      invite,
      userId: input.userId,
      connectionId: consumed.connectionId,
      status: consumed.status,
    });

    await emitConnectionAcceptanceSideEffects(ports, data);

    return { ok: true, data };
  };
