import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { sql } from '@pagespace/db/operators';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { getBatchPagePermissions } from '@pagespace/lib/permissions/permissions';
import { getMemberDriveIds } from '@pagespace/lib/permissions/member-drives';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { decryptFieldValuesOnce } from '@pagespace/lib/encryption/field-crypto';
import type { InboxItem, InboxResponse } from '@pagespace/lib/types';
import { parseBoundedIntParam } from '@/lib/utils/query-params';
import { toISOTimestamp } from '@/lib/utils/timestamp';
import { byCursor, cursorOf, parseConversationCursor, pastCursor, type ConversationSort } from '@/lib/messages/conversation-cursor';
import type { ChannelRow, DMRow } from '@/types/messaging';
import { actorFromAuth } from '@/lib/auth/request-actor';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };

// The ids in byte order, whatever the database's language, because DMs and channels are put together here.
const DM_SORT: ConversationSort = { time: sql`dd."lastMessageAt"`, id: sql`dd.id COLLATE "C"` };
const CHANNEL_SORT: ConversationSort = { time: sql`clm.last_message_at`, id: sql`ch.id COLLATE "C"` };

// GET /api/inbox - Get unified inbox (DMs + channels)
export async function GET(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;
    const actor = actorFromAuth(auth);
    const userId = auth.userId;

    const { searchParams } = new URL(request.url);
    const limit = parseBoundedIntParam(searchParams.get('limit'), {
      defaultValue: 20,
      min: 1,
      max: 100,
    });
    // Before #3568 the cursor was a time only, or `id:<id>` for a row without messages.
    const cursorParam = searchParams.get('cursor')?.replace(/^id:/, '|');
    const cursor = cursorParam ? parseConversationCursor(cursorParam) : undefined;
    if (cursor === null) {
      return NextResponse.json({ error: 'Invalid cursor' }, { status: 400 });
    }
    const pastSort = (sort: ConversationSort) => (cursor ? sql`WHERE ${pastCursor(sort, cursor, 'after')}` : sql``);
    const driveId = searchParams.get('driveId'); // Optional: filter to specific drive
    const typeParam = searchParams.get('type');
    const type: 'dm' | 'channel' | 'all' =
      typeParam === 'dm' || typeParam === 'channel' ? typeParam : 'all';

    if (type === 'dm' && driveId) {
      return NextResponse.json(
        { error: 'type=dm cannot be combined with driveId (DMs are user-scoped)' },
        { status: 400 }
      );
    }

    // Fetch one extra row to determine if there are more results
    const fetchLimit = limit + 1;

    const items: InboxItem[] = [];

    // Channel candidate drives: the ones the user is a member of, owned or joined (org-aware).
    // getBatchPagePermissions below stays the access decision.
    const memberDriveIds = type === 'dm' ? [] : await getMemberDriveIds(actor, { includeTrashed: true });

    if (driveId) {
      // Drive-specific inbox: only channels from this drive
      const channelResults = await db.execute<ChannelRow>(sql`
        WITH drive_channels AS (
          SELECT
            p.id,
            p.title,
            p."driveId",
            d.name as drive_name
          FROM pages p
          INNER JOIN drives d ON d.id = p."driveId"
          -- Candidate filter only; getBatchPagePermissions below is the access
          -- decision. An explicit grant beats membership there, so a channel
          -- shared with someone outside the drive must survive to be asked
          -- about. Expiry uses now() at time zone utc because expiresAt is a
          -- UTC wall clock stored without a zone: a bare now() would compare it
          -- against the session zone and be wrong in both directions.
          LEFT JOIN page_permissions pp
            ON pp."pageId" = p.id
            AND pp."userId" = ${userId}
            AND pp."canView" = true
            AND (pp."expiresAt" IS NULL OR pp."expiresAt" > (now() at time zone 'utc'))
          WHERE p.type = 'CHANNEL'
            AND p."isTrashed" = false
            AND p."driveId" = ${driveId}
            AND (
              p."driveId" = ANY(${sql.param(memberDriveIds)}::text[])
              OR pp."userId" IS NOT NULL
            )
        ),
        channel_last_messages AS (
          SELECT DISTINCT ON (cm."pageId")
            cm."pageId",
            cm.content as last_message,
            cm."createdAt" as last_message_at,
            COALESCE(cm."aiMeta"->>'senderName', u.name) as sender_name,
            -- Agent marker (Phase 2c): only a user sender has an account type;
            -- an AI page sender (aiMeta.senderName) is not a user account.
            CASE WHEN cm."aiMeta"->>'senderName' IS NULL THEN u."accountType" END as sender_account_type
          FROM channel_messages cm
          INNER JOIN drive_channels dc ON dc.id = cm."pageId"
          LEFT JOIN users u ON u.id = cm."userId"
          ORDER BY cm."pageId", cm."createdAt" DESC
        ),
        channel_unread AS (
          SELECT cm."pageId", COUNT(*) as unread_count
          FROM channel_messages cm
          LEFT JOIN channel_read_status crs
            ON crs."channelId" = cm."pageId" AND crs."userId" = ${userId}
          WHERE cm."isActive" = true
            AND cm."createdAt" > COALESCE(crs."lastReadAt", '1970-01-01'::timestamp)
            AND (
              cm."userId" != ${userId}
              OR cm."aiMeta"->>'senderType' = 'agent'
            )
          GROUP BY cm."pageId"
        )
        SELECT
          ch.id,
          ${cursorOf(CHANNEL_SORT)} as cursor,
          ch.title as name,
          ch."driveId" as drive_id,
          ch.drive_name,
          clm.last_message,
          clm.last_message_at,
          clm.sender_name,
          clm.sender_account_type,
          COALESCE(cu.unread_count, 0) as unread_count
        FROM drive_channels ch
        LEFT JOIN channel_last_messages clm ON clm."pageId" = ch.id
        LEFT JOIN channel_unread cu ON cu."pageId" = ch.id
        ${pastSort(CHANNEL_SORT)}
        ORDER BY ${CHANNEL_SORT.time} DESC NULLS LAST, ${CHANNEL_SORT.id} DESC
        LIMIT ${fetchLimit}
      `);

      const channelPermissions = await getBatchPagePermissions(
        actor,
        channelResults.rows.map((row) => row.id)
      );
      // Permission-filter BEFORE decrypting: a non-viewable channel's sender
      // PII must never enter the decrypt batch (an undecryptable value there
      // would otherwise fail the whole request, where it used to be skipped).
      const visibleChannelRows = channelResults.rows.filter(
        (row) => channelPermissions.get(row.id)?.canView
      );

      // Paginate BEFORE decrypting so rows the page limit discards never
      // enter the decrypt batch (the fetch reads limit + 1 rows).
      const hasMore = visibleChannelRows.length > limit;
      const pageRows = visibleChannelRows.slice(0, limit);

      // Decrypt PII at the edge (GDPR #965): sender_name COALESCEs an AI senderName
      // (plaintext) with users.name (ciphertext). The rows carry no user ids, so
      // dedup is keyed by the stored value itself — the same user repeated across
      // rows repeats the same stored ciphertext, which is exactly one decrypt.
      const lookupSenderName = await decryptFieldValuesOnce(
        pageRows.map((row) => row.sender_name)
      );

      for (const row of pageRows) {
        items.push({
          id: row.id,
          type: 'channel',
          name: row.name,
          avatarUrl: null,
          lastMessageAt: toISOTimestamp(row.last_message_at),
          lastMessagePreview: row.last_message ? row.last_message.substring(0, 100) : null,
          lastMessageSender: lookupSenderName(row.sender_name),
          lastMessageSenderAccountType: row.sender_account_type ?? null,
          unreadCount: parseInt(row.unread_count) || 0,
          driveId: row.drive_id,
          driveName: row.drive_name,
        });
      }

      const nextCursor = pageRows.at(-1)?.cursor ?? null;

      auditRequest(request, { eventType: 'data.read', userId, resourceType: 'inbox', resourceId: 'self' });

      return NextResponse.json({
        items,
        pagination: {
          hasMore,
          nextCursor,
        },
      } satisfies InboxResponse);
    } else {
      // Dashboard inbox: DMs + all channels from all drives

      // Fetch DM conversations with cursor filtering (skipped when filter excludes DMs)
      let dmRows: DMRow[] = [];
      if (type !== 'channel') {
        const dmResults = await db.execute<DMRow>(sql`
          WITH dm_data AS (
            SELECT
              c.id,
              c."lastMessageAt",
              c."lastMessagePreview",
              CASE
                WHEN c."participant1Id" = ${userId} THEN c."participant2Id"
                ELSE c."participant1Id"
              END as other_user_id
            FROM dm_conversations c
            WHERE c."participant1Id" = ${userId} OR c."participant2Id" = ${userId}
          ),
          unread_counts AS (
            SELECT
              dm."conversationId",
              COUNT(*) as unread_count
            FROM direct_messages dm
            INNER JOIN dm_data dd ON dm."conversationId" = dd.id
            WHERE dm."senderId" = dd.other_user_id
              AND dm."isRead" = false
              AND dm."isActive" = true
            GROUP BY dm."conversationId"
          )
          SELECT
            dd.id,
            ${cursorOf(DM_SORT)} as cursor,
            dd."lastMessageAt" as last_message_at,
            dd."lastMessagePreview" as last_message,
            u.name as other_user_name,
            u."accountType" as other_user_account_type,
            u.image as other_user_image,
            up."displayName" as other_user_display_name,
            up."avatarUrl" as other_user_avatar_url,
            COALESCE(uc.unread_count, 0) as unread_count
          FROM dm_data dd
          LEFT JOIN users u ON u.id = dd.other_user_id
          LEFT JOIN user_profiles up ON up."userId" = dd.other_user_id
          LEFT JOIN unread_counts uc ON uc."conversationId" = dd.id
          ${pastSort(DM_SORT)}
          ORDER BY ${DM_SORT.time} DESC NULLS LAST, ${DM_SORT.id} DESC
          LIMIT ${fetchLimit}
        `);
        dmRows = dmResults.rows;
      }

      // Fetch channels from all drives user is member of or owns (skipped when filter excludes channels)
      let visibleChannelRows: ChannelRow[] = [];
      if (type !== 'dm') {
        const channelResults = await db.execute<ChannelRow>(sql`
          WITH user_channels AS (
            SELECT
              p.id,
              p.title,
              p."driveId",
              d.name as drive_name
            FROM pages p
            INNER JOIN drives d ON d.id = p."driveId"
            -- Candidate filter only. Same member-drive set and predicate as the drive-scoped
            -- query above and as countChannelUnread in
            -- apps/web/src/app/api/sidebar/badges/route.ts, which is why the nav
            -- badge and these pills agree about which channels exist; change one
            -- and change all three.
            LEFT JOIN page_permissions pp
              ON pp."pageId" = p.id
              AND pp."userId" = ${userId}
              AND pp."canView" = true
              AND (pp."expiresAt" IS NULL OR pp."expiresAt" > (now() at time zone 'utc'))
            WHERE p.type = 'CHANNEL'
              AND p."isTrashed" = false
              AND (
                p."driveId" = ANY(${sql.param(memberDriveIds)}::text[])
                OR pp."userId" IS NOT NULL
              )
          ),
          channel_last_messages AS (
            SELECT DISTINCT ON (cm."pageId")
              cm."pageId",
              cm.content as last_message,
              cm."createdAt" as last_message_at,
              COALESCE(cm."aiMeta"->>'senderName', u.name) as sender_name,
              -- Agent marker (Phase 2c): only a user sender has an account type;
              -- an AI page sender (aiMeta.senderName) is not a user account.
              CASE WHEN cm."aiMeta"->>'senderName' IS NULL THEN u."accountType" END as sender_account_type
            FROM channel_messages cm
            INNER JOIN user_channels uc ON uc.id = cm."pageId"
            LEFT JOIN users u ON u.id = cm."userId"
            ORDER BY cm."pageId", cm."createdAt" DESC
          ),
          channel_unread AS (
            SELECT cm."pageId", COUNT(*) as unread_count
            FROM channel_messages cm
            LEFT JOIN channel_read_status crs
              ON crs."channelId" = cm."pageId" AND crs."userId" = ${userId}
            WHERE cm."isActive" = true
              AND cm."createdAt" > COALESCE(crs."lastReadAt", '1970-01-01'::timestamp)
              AND (
                cm."userId" != ${userId}
                OR cm."aiMeta"->>'senderType' = 'agent'
              )
            GROUP BY cm."pageId"
          )
          SELECT
            ch.id,
            ${cursorOf(CHANNEL_SORT)} as cursor,
            ch.title as name,
            ch."driveId" as drive_id,
            ch.drive_name,
            clm.last_message,
            clm.last_message_at,
            clm.sender_name,
            clm.sender_account_type,
            COALESCE(cu.unread_count, 0) as unread_count
          FROM user_channels ch
          LEFT JOIN channel_last_messages clm ON clm."pageId" = ch.id
          LEFT JOIN channel_unread cu ON cu."pageId" = ch.id
          ${pastSort(CHANNEL_SORT)}
          ORDER BY ${CHANNEL_SORT.time} DESC NULLS LAST, ${CHANNEL_SORT.id} DESC
          LIMIT ${fetchLimit}
        `);
        const channelPermissions = await getBatchPagePermissions(
          actor,
          channelResults.rows.map((row) => row.id)
        );
        // Permission-filter BEFORE decrypting: a non-viewable channel's sender
        // PII must never enter the decrypt batch (an undecryptable value there
        // would otherwise fail the whole request, where it used to be skipped).
        visibleChannelRows = channelResults.rows.filter(
          (row) => channelPermissions.get(row.id)?.canView
        );
      }

      // Combine both feeds and sort/paginate BEFORE decrypting, so rows the
      // page limit discards never enter the decrypt batch.
      type PendingInboxRow =
        | { kind: 'dm'; row: DMRow }
        | { kind: 'channel'; row: ChannelRow };
      const pendingRows: PendingInboxRow[] = [
        ...dmRows.map((row) => ({ kind: 'dm' as const, row })),
        ...visibleChannelRows.map((row) => ({ kind: 'channel' as const, row })),
      ];
      pendingRows.sort((a, b) => byCursor(a.row, b.row));

      const hasMore = pendingRows.length > limit;
      const pageRows = pendingRows.slice(0, limit);

      // Decrypt PII at the edge (GDPR #965): one batched decrypt for the rows
      // that survive pagination. Profile displayName and AI senderName stay
      // plaintext; users.name is ciphertext (the value-keyed lookup handles
      // both). DM names whose profile displayName already wins are excluded,
      // matching the previous short-circuit.
      const lookupName = await decryptFieldValuesOnce(
        pageRows.map((pending) =>
          pending.kind === 'dm'
            ? (pending.row.other_user_display_name ? null : pending.row.other_user_name)
            : pending.row.sender_name
        )
      );

      for (const pending of pageRows) {
        if (pending.kind === 'dm') {
          const { row } = pending;
          items.push({
            id: row.id,
            type: 'dm',
            name: (row.other_user_display_name || lookupName(row.other_user_name)) ?? '',
            accountType: row.other_user_account_type ?? null,
            avatarUrl: row.other_user_image || row.other_user_avatar_url,
            lastMessageAt: toISOTimestamp(row.last_message_at),
            lastMessagePreview: row.last_message,
            lastMessageSender: null,
            unreadCount: parseInt(row.unread_count) || 0,
          });
        } else {
          const { row } = pending;
          items.push({
            id: row.id,
            type: 'channel',
            name: row.name,
            avatarUrl: null,
            lastMessageAt: toISOTimestamp(row.last_message_at),
            lastMessagePreview: row.last_message ? row.last_message.substring(0, 100) : null,
            lastMessageSender: lookupName(row.sender_name),
            lastMessageSenderAccountType: row.sender_account_type ?? null,
            unreadCount: parseInt(row.unread_count) || 0,
            driveId: row.drive_id,
            driveName: row.drive_name,
          });
        }
      }

      const nextCursor = pageRows.at(-1)?.row.cursor ?? null;

      auditRequest(request, { eventType: 'data.read', userId, resourceType: 'inbox', resourceId: 'self' });

      return NextResponse.json({
        items,
        pagination: {
          hasMore,
          nextCursor,
        },
      } satisfies InboxResponse);
    }
  } catch (error) {
    loggers.api.error('Error fetching inbox:', error as Error);
    return NextResponse.json(
      { error: 'Failed to fetch inbox' },
      { status: 500 }
    );
  }
}
