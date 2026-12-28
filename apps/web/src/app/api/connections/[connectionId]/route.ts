import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { and, eq } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'
import { userProfiles } from '@pagespace/db/schema/members'
import { connections } from '@pagespace/db/schema/social';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { decryptField } from '@pagespace/lib/encryption/field-crypto';
import { createNotification, markConnectionRequestActioned } from '@pagespace/lib/notifications/notifications';
import { blockUser, CONNECTION_CHANGE_REFUSED, isBlockedBetween } from '@/lib/repositories/user-block-repository';
import { withAgentMarker } from '@pagespace/lib/auth/agent/display-name';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };

type Connection = typeof connections.$inferSelect;

/** A block may be changed only by the person who placed it. */
const isBlockedByOther = (connection: Connection, userId: string) =>
  connection.status === 'BLOCKED' && connection.blockedBy !== userId;

/** The row, only while it is still in the state it was read in: a change that lost a race matches nothing. */
const unchanged = (connection: Connection) =>
  and(
    eq(connections.id, connection.id),
    eq(connections.status, connection.status),
    connection.blockedBy === null ? undefined : eq(connections.blockedBy, connection.blockedBy),
  );

const refused = () => NextResponse.json({ error: CONNECTION_CHANGE_REFUSED }, { status: 409 });

/** Delete the row as it was read. False when it changed in the meantime. */
const deleteUnchanged = async (connection: Connection): Promise<boolean> => {
  const removed = await db.delete(connections).where(unchanged(connection)).returning({ id: connections.id });
  return removed.length > 0;
};

// PATCH /api/connections/[connectionId] - Accept, reject, or block a connection
export async function PATCH(
  request: Request,
  context: { params: Promise<{ connectionId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) return auth.error;
    const userId = auth.userId;

    const { connectionId } = await context.params;
    const body = await request.json();
    const { action } = body;

    auditRequest(request, { eventType: 'data.write', userId, resourceType: 'connection', resourceId: connectionId, details: { action } });

    if (!['accept', 'reject', 'block', 'unblock'].includes(action)) {
      return NextResponse.json(
        { error: 'Invalid action' },
        { status: 400 }
      );
    }

    // Get the connection
    const [connection] = await db
      .select()
      .from(connections)
      .where(eq(connections.id, connectionId))
      .limit(1);

    if (!connection) {
      return NextResponse.json(
        { error: 'Connection not found' },
        { status: 404 }
      );
    }

    // Check if user is part of this connection
    if (connection.user1Id !== userId && connection.user2Id !== userId) {
      return NextResponse.json(
        { error: 'Unauthorized to modify this connection' },
        { status: 403 }
      );
    }

    if (isBlockedByOther(connection, userId)) return refused();

    let updateData: Record<string, unknown> = {};
    let notificationType: string | null = null;
    let notifyUserId: string | null = null;

    switch (action) {
      case 'accept':
        // Only the recipient can accept
        if (connection.requestedBy === userId) {
          return NextResponse.json(
            { error: 'Cannot accept your own request' },
            { status: 400 }
          );
        }
        if (connection.status !== 'PENDING') {
          return NextResponse.json(
            { error: 'Connection is not pending' },
            { status: 400 }
          );
        }
        // Older data can hold a second row for the pair, stored the other way round, with a block on it.
        if (await isBlockedBetween(connection.user1Id, connection.user2Id)) return refused();
        updateData = {
          status: 'ACCEPTED',
          acceptedAt: new Date(),
        };
        notificationType = 'CONNECTION_ACCEPTED';
        notifyUserId = connection.requestedBy;
        break;

      case 'reject':
        // Only the recipient can reject
        if (connection.requestedBy === userId) {
          return NextResponse.json(
            { error: 'Cannot reject your own request' },
            { status: 400 }
          );
        }
        if (connection.status !== 'PENDING') {
          return NextResponse.json(
            { error: 'Connection is not pending' },
            { status: 400 }
          );
        }
        // Delete the connection request instead of updating status
        if (!(await deleteUnchanged(connection))) return refused();

        // Get the name of the person rejecting
        const [rejectUser] = await db
          .select({
            name: users.name,
            displayName: userProfiles.displayName,
            accountType: users.accountType,
          })
          .from(users)
          .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
          .where(eq(users.id, userId))
          .limit(1);

        // Decrypt PII at the edge (GDPR #965): the actor name is snapshotted into
        // the notification message/metadata. Profile displayName stays plaintext.
        // An agent actor is marked in the stored text (Agent Signup Phase 2c).
        const rejectUserName = withAgentMarker(rejectUser?.displayName || (await decryptField(rejectUser?.name)) || 'Someone', rejectUser?.accountType);

        // Send rejection notification (broadcast via Socket.IO)
        await createNotification({
          userId: connection.requestedBy,
          type: 'CONNECTION_REJECTED',
          title: 'Connection Request Declined',
          message: `${rejectUserName} declined your connection request`,
          metadata: {
            rejecterName: rejectUserName,
          },
          triggeredByUserId: userId,
        });

        await markConnectionRequestActioned(connectionId, userId, 'rejected');

        auditRequest(request, { eventType: 'data.write', userId, resourceType: 'connection', resourceId: connectionId, details: { action: 'reject' } });

        return NextResponse.json({ success: true });

      case 'block': {
        const otherUserId = connection.user1Id === userId ? connection.user2Id : connection.user1Id;
        const result = await blockUser(userId, otherUserId);
        if (!result.blocked) return refused();

        auditRequest(request, { eventType: 'data.write', userId, resourceType: 'connection', resourceId: result.connection.id, details: { action: 'block' } });

        return NextResponse.json({ connection: result.connection });
      }

      case 'unblock':
        if (connection.status !== 'BLOCKED') {
          return NextResponse.json(
            { error: 'Connection is not blocked' },
            { status: 400 }
          );
        }
        // Reset to pending or delete based on your preference
        if (!(await deleteUnchanged(connection))) return refused();

        auditRequest(request, { eventType: 'data.write', userId, resourceType: 'connection', resourceId: connectionId, details: { action: 'unblock' } });

        return NextResponse.json({ success: true });
    }

    // Update the connection
    const [updatedConnection] = await db
      .update(connections)
      .set(updateData)
      .where(unchanged(connection))
      .returning();
    if (!updatedConnection) return refused();

    // Mark the CONNECTION_REQUEST notification as actioned for the accepting user
    if (action === 'accept') {
      await markConnectionRequestActioned(connectionId, userId, 'accepted');
    }

    // Send notification if needed
    if (notificationType && notifyUserId) {
      // Get the name of the person performing the action
      const [actionUser] = await db
        .select({
          name: users.name,
          displayName: userProfiles.displayName,
          accountType: users.accountType,
        })
        .from(users)
        .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
        .where(eq(users.id, userId))
        .limit(1);

      // Decrypt PII at the edge (GDPR #965): the actor name is snapshotted into
      // the notification message/metadata. Profile displayName stays plaintext.
      // An agent actor is marked in the stored text (Agent Signup Phase 2c).
      const actionUserName = withAgentMarker(actionUser?.displayName || (await decryptField(actionUser?.name)) || 'Someone', actionUser?.accountType);

      await createNotification({
        userId: notifyUserId!,
        type: notificationType as 'CONNECTION_ACCEPTED' | 'CONNECTION_REJECTED',
        title: notificationType === 'CONNECTION_ACCEPTED'
          ? 'Connection Request Accepted'
          : 'Connection Update',
        message: notificationType === 'CONNECTION_ACCEPTED'
          ? `${actionUserName} accepted your connection request`
          : 'Your connection status has been updated',
        metadata: {
          accepterName: notificationType === 'CONNECTION_ACCEPTED' ? actionUserName : undefined,
          rejecterName: notificationType === 'CONNECTION_REJECTED' ? actionUserName : undefined,
        },
        triggeredByUserId: userId,
      });
    }

    auditRequest(request, { eventType: 'data.write', userId, resourceType: 'connection', resourceId: connectionId, details: { action } });

    return NextResponse.json({ connection: updatedConnection });
  } catch (error) {
    loggers.api.error('Error updating connection:', error as Error);
    return NextResponse.json(
      { error: 'Failed to update connection' },
      { status: 500 }
    );
  }
}

// DELETE /api/connections/[connectionId] - Remove a connection
export async function DELETE(
  request: Request,
  context: { params: Promise<{ connectionId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) return auth.error;
    const userId = auth.userId;

    const { connectionId } = await context.params;

    auditRequest(request, { eventType: 'data.delete', userId, resourceType: 'connection', resourceId: connectionId });

    // Get the connection
    const [connection] = await db
      .select()
      .from(connections)
      .where(eq(connections.id, connectionId))
      .limit(1);

    if (!connection) {
      return NextResponse.json(
        { error: 'Connection not found' },
        { status: 404 }
      );
    }

    // Check if user is part of this connection
    if (connection.user1Id !== userId && connection.user2Id !== userId) {
      return NextResponse.json(
        { error: 'Unauthorized to delete this connection' },
        { status: 403 }
      );
    }

    if (isBlockedByOther(connection, userId)) return refused();

    if (!(await deleteUnchanged(connection))) return refused();

    auditRequest(request, { eventType: 'data.delete', userId, resourceType: 'connection', resourceId: connectionId });

    return NextResponse.json({ success: true });
  } catch (error) {
    loggers.api.error('Error deleting connection:', error as Error);
    return NextResponse.json(
      { error: 'Failed to delete connection' },
      { status: 500 }
    );
  }
}
