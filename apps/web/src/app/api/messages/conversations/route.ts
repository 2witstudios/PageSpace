import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq, and, or, sql } from '@pagespace/db/operators'
import { dmConversations, connections } from '@pagespace/db/schema/social';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { isEmailVerified } from '@pagespace/lib/auth/verification-utils';
import { decryptUsersByIdOnce } from '@pagespace/lib/auth/user-repository';
import { usersShareDrive } from '@pagespace/lib/permissions/permissions';
import { parseBoundedIntParam } from '@/lib/utils/query-params';
import { toISOTimestamp } from '@/lib/utils/timestamp';
import { cursorOf, parseConversationCursor, pastCursor, type ConversationSort } from '@/lib/messages/conversation-cursor';
import type { ConversationRow } from '@/types/messaging';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

const SORT: ConversationSort = { time: sql`c."lastMessageAt"`, id: sql`c.id` };

// GET /api/messages/conversations - Get user's DM conversations with pagination
export async function GET(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;
    const userId = auth.userId;

    const { searchParams } = new URL(request.url);
    const limit = parseBoundedIntParam(searchParams.get('limit'), {
      defaultValue: 20,
      min: 1,
      max: 100,
    });
    const cursorParam = searchParams.get('cursor');
    const cursor = cursorParam ? parseConversationCursor(cursorParam) : undefined;
    if (cursor === null) {
      return NextResponse.json({ error: 'Invalid cursor' }, { status: 400 });
    }
    const direction = searchParams.get('direction') === 'before' ? 'before' : 'after';

    // Single optimized query using CTE to eliminate N+1 problem
    const conversationDetails = await db.execute<ConversationRow>(sql`
      WITH conversation_data AS (
        SELECT
          c.id,
          c."participant1Id",
          c."participant2Id",
          c."lastMessageAt",
          c."lastMessagePreview",
          c."participant1LastRead",
          c."participant2LastRead",
          c."createdAt",
          ${cursorOf(SORT)} as cursor,
          CASE
            WHEN c."participant1Id" = ${userId} THEN c."participant2Id"
            ELSE c."participant1Id"
          END as other_user_id,
          CASE
            WHEN c."participant1Id" = ${userId} THEN c."participant1LastRead"
            ELSE c."participant2LastRead"
          END as last_read
        FROM dm_conversations c
        WHERE (c."participant1Id" = ${userId} OR c."participant2Id" = ${userId})
        ${cursor ? sql`AND ${pastCursor(SORT, cursor, direction)}` : sql``}
        ORDER BY c."lastMessageAt" DESC NULLS LAST, c.id DESC
        LIMIT ${limit + 1}
      ),
      unread_counts AS (
        SELECT
          dm."conversationId",
          COUNT(*) as unread_count
        FROM direct_messages dm
        INNER JOIN conversation_data cd ON dm."conversationId" = cd.id
        WHERE dm."senderId" = cd.other_user_id
          AND dm."isRead" = false
          AND dm."isActive" = true
        GROUP BY dm."conversationId"
      )
      SELECT
        cd.id,
        cd."participant1Id",
        cd."participant2Id",
        cd."lastMessageAt",
        cd."lastMessagePreview",
        cd."participant1LastRead",
        cd."participant2LastRead",
        cd."createdAt",
        cd.cursor,
        cd.last_read,
        u.id as other_user_id,
        u.name as other_user_name,
        u."accountType" as other_user_account_type,
        u.email as other_user_email,
        u.image as other_user_image,
        up.username as other_user_username,
        up."displayName" as other_user_display_name,
        up."avatarUrl" as other_user_avatar_url,
        COALESCE(uc.unread_count, 0) as unread_count
      FROM conversation_data cd
      LEFT JOIN users u ON u.id = cd.other_user_id
      LEFT JOIN user_profiles up ON up."userId" = cd.other_user_id
      LEFT JOIN unread_counts uc ON uc."conversationId" = cd.id
      ORDER BY cd."lastMessageAt" DESC NULLS LAST, cd.id DESC
    `);
    // One row more than the page was asked for, to know whether there is another.
    const rows = conversationDetails.rows.slice(0, limit);
    const hasMore = conversationDetails.rows.length > limit;
    const nextCursor = hasMore ? rows[limit - 1].cursor : null;

    // Decrypt PII at the edge so the DM list shows plaintext name/email —
    // batched once per request per unique counterpart, not once per row.
    const decryptedOtherUsersById = await decryptUsersByIdOnce(
      rows.map((row) =>
        row.other_user_id
          ? { id: row.other_user_id, name: row.other_user_name, email: row.other_user_email }
          : null
      )
    );

    const conversations = rows.map((row) => {
      const decryptedOtherUser = row.other_user_id
        ? decryptedOtherUsersById.get(row.other_user_id)
        : undefined;
      return {
        id: row.id,
        participant1Id: row.participant1Id,
        participant2Id: row.participant2Id,
        lastMessageAt: toISOTimestamp(row.lastMessageAt),
        lastMessagePreview: row.lastMessagePreview,
        participant1LastRead: toISOTimestamp(row.participant1LastRead),
        participant2LastRead: toISOTimestamp(row.participant2LastRead),
        createdAt: toISOTimestamp(row.createdAt),
        lastRead: toISOTimestamp(row.last_read),
        otherUser: {
          id: row.other_user_id,
          // Fail closed: on a missing join row emit null, never the raw
          // (potentially ciphertext) column value.
          name: decryptedOtherUser?.name ?? null,
          // Marks a self-named AI agent account beside the name (Phase 2c).
          accountType: row.other_user_account_type ?? null,
          email: decryptedOtherUser?.email ?? null,
          image: row.other_user_image,
          username: row.other_user_username,
          displayName: row.other_user_display_name,
          avatarUrl: row.other_user_avatar_url,
        },
        unreadCount: parseInt(row.unread_count) || 0,
      };
    });

    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'conversation', resourceId: 'self', details: { count: conversations.length } });

    return NextResponse.json({
      conversations,
      pagination: {
        hasMore,
        nextCursor,
        limit
      }
    });
  } catch (error) {
    loggers.api.error('Error fetching conversations:', error as Error);
    return NextResponse.json(
      { error: 'Failed to fetch conversations' },
      { status: 500 }
    );
  }
}

// POST /api/messages/conversations - Create a new conversation
export async function POST(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;
    const userId = auth.userId;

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
    const { recipientId } = body;

    if (!recipientId) {
      return NextResponse.json(
        { error: 'Recipient ID is required' },
        { status: 400 }
      );
    }

    if (recipientId === userId) {
      return NextResponse.json(
        { error: 'Cannot start conversation with yourself' },
        { status: 400 }
      );
    }

    // Block precedence: a BLOCKED relationship denies DMs even when the users
    // share a drive. Otherwise, eligibility = accepted connection OR shared
    // drive membership.
    const [relationship] = await db
      .select({ status: connections.status })
      .from(connections)
      .where(
        and(
          or(
            and(
              eq(connections.user1Id, userId),
              eq(connections.user2Id, recipientId)
            ),
            and(
              eq(connections.user1Id, recipientId),
              eq(connections.user2Id, userId)
            )
          ),
          or(
            eq(connections.status, 'ACCEPTED'),
            eq(connections.status, 'BLOCKED')
          )
        )
      )
      .limit(1);

    if (relationship?.status === 'BLOCKED') {
      return NextResponse.json(
        { error: 'You can\'t message this user' },
        { status: 403 }
      );
    }

    const isEligible =
      relationship?.status === 'ACCEPTED' ||
      (await usersShareDrive(userId, recipientId));

    if (!isEligible) {
      return NextResponse.json(
        { error: 'You can\'t message this user' },
        { status: 403 }
      );
    }

    // Ensure participant1Id < participant2Id for consistency
    const [participant1Id, participant2Id] = [userId, recipientId].sort();

    // Check if conversation already exists
    const [existingConversation] = await db
      .select()
      .from(dmConversations)
      .where(
        and(
          eq(dmConversations.participant1Id, participant1Id),
          eq(dmConversations.participant2Id, participant2Id)
        )
      )
      .limit(1);

    if (existingConversation) {
      return NextResponse.json({ conversation: existingConversation });
    }

    // Create new conversation
    const [newConversation] = await db
      .insert(dmConversations)
      .values({
        participant1Id,
        participant2Id,
      })
      .returning();

    return NextResponse.json({ conversation: newConversation });
  } catch (error) {
    loggers.api.error('Error creating conversation:', error as Error);
    return NextResponse.json(
      { error: 'Failed to create conversation' },
      { status: 500 }
    );
  }
}
