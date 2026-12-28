import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq, ne, and, or, desc, inArray } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'
import { userProfiles } from '@pagespace/db/schema/members'
import { connections } from '@pagespace/db/schema/social';
import { decryptUsersByIdOnce } from '@pagespace/lib/auth/user-repository';
import { decryptField } from '@pagespace/lib/encryption/field-crypto';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { createNotification } from '@pagespace/lib/notifications/notifications';
import { isEmailVerified } from '@pagespace/lib/auth/verification-utils';
import { withAgentMarker } from '@pagespace/lib/auth/agent/display-name';

const AUTH_OPTIONS_READ = { allow: ['session', 'mcp'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session', 'mcp'] as const, requireCSRF: true };

// GET /api/connections - Get user's connections
export async function GET(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;
    const userId = auth.userId;

    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'connections', resourceId: 'self' });

    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status') || 'ACCEPTED';

    // Get all connections where user is either user1 or user2
    const userConnections = await db
      .select({
        id: connections.id,
        status: connections.status,
        requestedAt: connections.requestedAt,
        acceptedAt: connections.acceptedAt,
        requestMessage: connections.requestMessage,
        user1Id: connections.user1Id,
        user2Id: connections.user2Id,
        requestedBy: connections.requestedBy,
        blockedBy: connections.blockedBy,
      })
      .from(connections)
      .where(
        and(
          or(
            eq(connections.user1Id, userId),
            eq(connections.user2Id, userId)
          ),
          eq(connections.status, status as 'PENDING' | 'ACCEPTED' | 'BLOCKED'),
          // A block is shown only to the person who placed it.
          or(ne(connections.status, 'BLOCKED'), eq(connections.blockedBy, userId))
        )
      )
      .orderBy(desc(connections.acceptedAt), desc(connections.requestedAt));

    // Collect all other user IDs and batch-fetch their details
    const otherUserIds = userConnections
      .filter(conn => conn.user1Id && conn.user2Id)
      .map(conn => conn.user1Id === userId ? conn.user2Id : conn.user1Id);

    const otherUsers = otherUserIds.length > 0
      ? await db
          .select({
            id: users.id,
            name: users.name,
            email: users.email,
            image: users.image,
            username: userProfiles.username,
            displayName: userProfiles.displayName,
            bio: userProfiles.bio,
            avatarUrl: userProfiles.avatarUrl,
          })
          .from(users)
          .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
          .where(inArray(users.id, otherUserIds))
      : [];

    // Decrypt each unique connected user's PII once for the whole request —
    // the returned id-keyed map is exactly the lookup the rows re-attach by.
    const userMap = await decryptUsersByIdOnce(otherUsers);

    const validConnections = userConnections
      .filter(conn => conn.user1Id && conn.user2Id)
      .map(conn => {
        const otherUserId = conn.user1Id === userId ? conn.user2Id : conn.user1Id;
        const otherUser = userMap.get(otherUserId);
        if (!otherUser) return null;
        return {
          ...conn,
          user: otherUser,
          isRequester: conn.requestedBy === userId,
        };
      })
      .filter(conn => conn !== null);

    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'connection', resourceId: '*', details: { count: validConnections.length } });

    return NextResponse.json({ connections: validConnections });
  } catch (error) {
    loggers.api.error('Error fetching connections:', error as Error);
    return NextResponse.json(
      { error: 'Failed to fetch connections' },
      { status: 500 }
    );
  }
}

// POST /api/connections - Send a connection request
export async function POST(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;
    const userId = auth.userId;

    auditRequest(request, { eventType: 'data.write', userId, resourceType: 'connection', resourceId: 'self' });

    // Check email verification
    const emailVerified = await isEmailVerified(userId);
    if (!emailVerified) {
      return NextResponse.json(
        {
          error: 'Email verification required. Please verify your email to perform this action.',
          requiresEmailVerification: true
        },
        { status: 403 }
      );
    }

    const body = await request.json();
    const { targetUserId, message } = body;

    if (!targetUserId) {
      return NextResponse.json(
        { error: 'Target user ID is required' },
        { status: 400 }
      );
    }

    if (targetUserId === userId) {
      return NextResponse.json(
        { error: 'Cannot connect with yourself' },
        { status: 400 }
      );
    }

    // Check if connection already exists
    const existingConnection = await db
      .select()
      .from(connections)
      .where(
        or(
          and(
            eq(connections.user1Id, userId),
            eq(connections.user2Id, targetUserId)
          ),
          and(
            eq(connections.user1Id, targetUserId),
            eq(connections.user2Id, userId)
          )
        )
      )
      .limit(1);

    if (existingConnection.length > 0) {
      const conn = existingConnection[0];
      if (conn.status === 'ACCEPTED') {
        return NextResponse.json(
          { error: 'Already connected with this user' },
          { status: 400 }
        );
      } else if (conn.status === 'PENDING') {
        return NextResponse.json(
          { error: 'Connection request already pending' },
          { status: 400 }
        );
      } else if (conn.status === 'BLOCKED') {
        return NextResponse.json(
          { error: 'Cannot send connection request' },
          { status: 400 }
        );
      }
    }

    // Ensure user1Id < user2Id for consistency
    const [user1Id, user2Id] = [userId, targetUserId].sort();

    // Create new connection request
    const [newConnection] = await db
      .insert(connections)
      .values({
        user1Id,
        user2Id,
        status: 'PENDING',
        requestedBy: userId,
        requestMessage: message,
      })
      .returning();

    // Get sender's name for the notification
    const [sender] = await db
      .select({
        name: users.name,
        displayName: userProfiles.displayName,
        accountType: users.accountType,
      })
      .from(users)
      .leftJoin(userProfiles, eq(users.id, userProfiles.userId))
      .where(eq(users.id, userId))
      .limit(1);

    // Decrypt the sender's name PII at the edge (GDPR #965) — it is embedded in
    // the notification message + email metadata (legacy plaintext passes through).
    // An agent sender is marked in the stored text (Agent Signup Phase 2c).
    const senderName = withAgentMarker(sender?.displayName || (await decryptField(sender?.name)) || 'Someone', sender?.accountType);

    // Send notification to target user (broadcasts via Socket.IO)
    await createNotification({
      userId: targetUserId,
      type: 'CONNECTION_REQUEST',
      title: 'New Connection Request',
      message: `${senderName} wants to connect with you`,
      metadata: {
        connectionId: newConnection.id,
        senderId: userId,
        requestMessage: message,
        requesterName: senderName, // For email template
      },
      triggeredByUserId: userId,
    });

    return NextResponse.json({ connection: newConnection });
  } catch (error) {
    loggers.api.error('Error creating connection request:', error as Error);
    return NextResponse.json(
      { error: 'Failed to create connection request' },
      { status: 500 }
    );
  }
}
