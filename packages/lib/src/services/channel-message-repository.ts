/**
 * Persistence seam for the channel message pipeline.
 *
 * Tests mock this module to assert validation outcomes and the insert/update
 * payloads without touching the ORM chain (per unit-test-rubric §4).
 *
 * Mirrors `dm-message-repository.ts` for the channel side.
 *
 * @module @pagespace/lib/services/channel-message-repository
 */

import { db } from '@pagespace/db/db';
import { and, asc, desc, eq, inArray, isNull, sql, type InferSelectModel } from '@pagespace/db/operators';
import {
  channelMessages,
  channelMessageAttachments,
  channelMessageReactions,
  channelReadStatus,
  channelThreadFollowers,
  type ChannelMessageAiMeta,
} from '@pagespace/db/schema/chat';
import { files } from '@pagespace/db/schema/storage';
import { MAX_MESSAGE_ATTACHMENTS, type MessageAttachmentInput } from './attachment-upload-core';
import { decryptField } from '../encryption/field-crypto';
import { afterCursor, beforeCursor, cursorOf, type MessageCursor } from './message-cursor';
import { deriveLatestTimestamp } from './message-derived-state';

export type ChannelMessageRow = InferSelectModel<typeof channelMessages>;
export type ChannelReactionRow = InferSelectModel<typeof channelMessageReactions>;

/**
 * Decrypt the joined author/reactor `name` PII on a loaded message row in place
 * (GDPR #965). `messageWith` joins `users.name`, which is AES-GCM ciphertext at
 * rest, so every channel-message read must decrypt it at this seam before the
 * row reaches a route/AI tool/broadcast. Legacy plaintext passes through
 * unchanged. Mutates in place to preserve the precise Drizzle-inferred type.
 */
async function decryptMessageRowPii(
  row:
    | {
        user?: { name: string | null } | null;
        reactions?: Array<{ user?: { name: string | null } | null }> | null;
      }
    | null
    | undefined,
): Promise<void> {
  if (!row) return;
  if (row.user && row.user.name != null) {
    row.user.name = await decryptField(row.user.name);
  }
  if (row.reactions) {
    await Promise.all(
      row.reactions.map(async (r) => {
        if (r.user && r.user.name != null) {
          r.user.name = await decryptField(r.user.name);
        }
      }),
    );
  }
}

const messageWith = {
  user: {
    columns: {
      id: true,
      name: true,
      image: true,
      // Marks a self-named AI agent account wherever the author is shown (Phase 2b).
      accountType: true,
    },
  },
  // Legacy single-attachment relation. Still read so a row written by a pod on
  // the previous build (which set only channel_messages.fileId) still renders;
  // goes away with the columns themselves.
  file: {
    columns: {
      id: true,
      mimeType: true,
      sizeBytes: true,
    },
  },
  // Shaped exactly like `reactions` above — a bare nested `with`. The rows
  // carry `position`; ordering is applied where they are consumed rather than
  // in this shared clause, which is `as const` and so cannot contextually type
  // an orderBy callback.
  attachments: {
    with: {
      file: {
        columns: {
          id: true,
          mimeType: true,
          sizeBytes: true,
        },
      },
    },
  },
  reactions: {
    with: {
      user: {
        columns: {
          id: true,
          name: true,
          // The reactions tooltip marks an agent reactor (Phase 2c).
          accountType: true,
        },
      },
    },
  },
  mirroredFrom: {
    columns: { parentId: true },
  },
} as const;

export interface ListChannelMessagesInput {
  pageId: string;
  limit: number;
  // Only rows strictly older than the cursor's message are returned.
  cursor?: MessageCursor;
}

async function listChannelMessages(input: ListChannelMessagesInput) {
  const conditions = [
    eq(channelMessages.pageId, input.pageId),
    eq(channelMessages.isActive, true),
    // Top-level only. Threads are exactly one level deep, and reply visibility
    // is owned by the thread panel — never the main message stream.
    isNull(channelMessages.parentId),
  ];

  if (input.cursor) {
    conditions.push(beforeCursor(channelMessages, input.cursor)!);
  }

  const rows = await db.query.channelMessages.findMany({
    where: and(...conditions),
    with: messageWith,
    extras: { cursor: cursorOf(channelMessages) },
    orderBy: [desc(channelMessages.createdAt), desc(channelMessages.id)],
    limit: input.limit,
  });
  await Promise.all(rows.map(decryptMessageRowPii));
  return rows;
}

export interface FindChannelMessageInPageInput {
  messageId: string;
  pageId: string;
}

async function findChannelMessageInPage(
  input: FindChannelMessageInPageInput
): Promise<ChannelMessageRow | null> {
  const row = await db.query.channelMessages.findFirst({
    where: and(
      eq(channelMessages.id, input.messageId),
      eq(channelMessages.pageId, input.pageId)
    ),
  });
  return row ?? null;
}

async function loadChannelMessageWithRelations(id: string) {
  const row = await db.query.channelMessages.findFirst({
    where: eq(channelMessages.id, id),
    with: messageWith,
  });
  await decryptMessageRowPii(row);
  return row;
}

export interface InsertChannelMessageInput {
  pageId: string;
  userId: string;
  content: string;
  attachments: MessageAttachmentInput[];
  quotedMessageId?: string | null;
  // Optional aiMeta passthrough — the channel webhook publisher (and any future
  // top-level non-human-authored post) needs this the same way
  // insertChannelThreadReply already does for replies.
  aiMeta?: ChannelMessageAiMeta | null;
}

export type InsertChannelMessageResult =
  | { kind: 'ok'; message: ChannelMessageRow }
  | { kind: 'not_found' }
  | { kind: 'too_many_attachments' };

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

type ChannelAttachmentLockResult = { kind: 'ok' } | { kind: 'not_found' };

/**
 * Lock every attached file row with SELECT ... FOR UPDATE, in one statement
 * ordered by id. Shared by insertChannelMessageWithAttachment and
 * insertChannelThreadReply (the top-level and thread-reply attachment paths)
 * so the two call sites can't drift out of sync with each other — mirrors the
 * `lockDriveRolesInOrder` shared-lock-helper pattern in drive-role-service.ts.
 * Channels have no `fileConversations`-equivalent link table, so this only
 * locks `files`, unlike the DM side's `lockAndValidateDmAttachments`.
 *
 * The ORDER BY is load-bearing now that a message can carry several files: two
 * concurrent sends sharing files {A, B} would otherwise be free to take
 * A-then-B and B-then-A and deadlock. Every path that locks these rows uses the
 * same global order — message rows, then `files` by id asc, then (on the DM
 * side) `file_conversations` by fileId asc.
 *
 * Callers with no attachments should skip calling this entirely — it always
 * locks, so it must stay conditional on a non-empty list at the call site.
 */
async function lockAndValidateChannelAttachments(
  tx: Tx,
  fileIds: string[]
): Promise<ChannelAttachmentLockResult> {
  // The same file may legitimately appear twice in one message: files.id is a
  // content hash, so attaching the same photo twice yields one id. Lock the
  // distinct set, but compare against that same distinct set.
  const unique = [...new Set(fileIds)].sort();

  const rows = await tx
    .select({ id: files.id })
    .from(files)
    .where(inArray(files.id, unique))
    .orderBy(asc(files.id))
    .for('update');

  if (rows.length !== unique.length) {
    return { kind: 'not_found' };
  }

  return { kind: 'ok' };
}

/**
 * Write the attachment rows for a just-inserted message, in the order the
 * client supplied them (which is the display order, and is unrelated to the
 * sorted order the file rows were locked in).
 */
async function insertChannelAttachmentRows(
  tx: Tx,
  messageId: string,
  attachments: MessageAttachmentInput[]
): Promise<void> {
  if (attachments.length === 0) return;
  await tx.insert(channelMessageAttachments).values(
    attachments.map((attachment, position) => ({
      messageId,
      fileId: attachment.fileId,
      attachmentMeta: attachment.attachmentMeta,
      position,
    }))
  );
}

/**
 * Validates the attachment (if any) and inserts the top-level channel
 * message in one transaction. The SELECT ... FOR UPDATE lock on `files`
 * blocks a concurrent delete of that row until this tx commits, so the
 * insert can never land pointing at a fileId that vanished mid-request.
 */
async function insertChannelMessageWithAttachment(
  input: InsertChannelMessageInput
): Promise<InsertChannelMessageResult> {
  if (input.attachments.length > MAX_MESSAGE_ATTACHMENTS) {
    return { kind: 'too_many_attachments' };
  }

  return db.transaction(async (tx) => {
    if (input.attachments.length > 0) {
      const check = await lockAndValidateChannelAttachments(
        tx,
        input.attachments.map((a) => a.fileId)
      );
      if (check.kind !== 'ok') {
        return check;
      }
    }

    const [row] = await tx
      .insert(channelMessages)
      .values({
        pageId: input.pageId,
        userId: input.userId,
        content: input.content,
        // Legacy columns keep carrying the first attachment so readers we have
        // not migrated yet (SDK, CLI, processor) keep working. Note this does
        // NOT protect attachments 1..N from the file reaper — the `file_pages`
        // link written at upload time does. Dropping these columns is a
        // separate, later change.
        fileId: input.attachments[0]?.fileId ?? null,
        attachmentMeta: input.attachments[0]?.attachmentMeta ?? null,
        quotedMessageId: input.quotedMessageId ?? null,
        aiMeta: input.aiMeta ?? undefined,
      })
      .returning();

    await insertChannelAttachmentRows(tx, row.id, input.attachments);

    return { kind: 'ok', message: row };
  });
}

export interface UpsertChannelReadStatusInput {
  userId: string;
  channelId: string;
  readAt: Date;
}

async function upsertChannelReadStatus(
  input: UpsertChannelReadStatusInput
): Promise<void> {
  await db
    .insert(channelReadStatus)
    .values({
      userId: input.userId,
      channelId: input.channelId,
      lastReadAt: input.readAt,
    })
    .onConflictDoUpdate({
      target: [channelReadStatus.userId, channelReadStatus.channelId],
      set: { lastReadAt: input.readAt },
    });
}

export interface FindChannelLastReadAtInput {
  userId: string;
  channelId: string;
}

/** The user's read watermark in a channel; null when they have never read it. */
async function findChannelLastReadAt(
  input: FindChannelLastReadAtInput
): Promise<Date | null> {
  const [row] = await db
    .select({ lastReadAt: channelReadStatus.lastReadAt })
    .from(channelReadStatus)
    .where(
      and(
        eq(channelReadStatus.userId, input.userId),
        eq(channelReadStatus.channelId, input.channelId)
      )
    );
  return row?.lastReadAt ?? null;
}

export interface UpdateChannelMessageContentInput {
  messageId: string;
  content: string;
  /** null when an undo brings back the text from before the edit. */
  editedAt: Date | null;
  // Optional aiMeta replacement for non-human-authored messages whose
  // metadata changes on edit (thread replies already support this on insert).
  aiMeta?: ChannelMessageAiMeta | null;
}

/** Where a change runs: on its own, or as part of the caller's transaction. */
type Handle = Pick<typeof db, 'transaction'>;

/**
 * Derives a thread's `replyCount` and `lastReplyAt` from the replies it has now, after one of them was deleted or
 * restored (#2153, #3567). Counting them, instead of adding or taking one, keeps the count right whatever order the
 * replies and their parent are deleted and restored in. The parent is locked first: of two concurrent changes, the
 * later one must see the other's reply as it was left.
 */
async function recomputeThread(tx: Tx, parentId: string): Promise<void> {
  await tx
    .select({ id: channelMessages.id })
    .from(channelMessages)
    .where(eq(channelMessages.id, parentId))
    .for('update');

  const replies = await tx
    .select({ createdAt: channelMessages.createdAt })
    .from(channelMessages)
    .where(
      and(
        eq(channelMessages.parentId, parentId),
        eq(channelMessages.isActive, true)
      )
    );

  await tx
    .update(channelMessages)
    .set({ replyCount: replies.length, lastReplyAt: deriveLatestTimestamp(replies.map((r) => r.createdAt)) })
    .where(eq(channelMessages.id, parentId));
}

interface ChannelMirrorEditPropagationInput {
  id: string;
  content: string;
  editedAt: Date | null;
  mirroredFromId: string | null;
}

/**
 * Propagate an edit to the other half of a `mirroredFromId` pair (#2153) —
 * a thread reply and its "Also send to channel" top-level mirror must never
 * disagree after one side is edited. Mirrors `propagateMirrorEdit` in
 * `dm-message-repository.ts`. Deliberately excludes `aiMeta`: that field
 * describes the sender of the specific row being edited, not shared content,
 * so it must never be copied across to the other row.
 */
async function propagateChannelMirrorEdit(
  tx: Tx,
  edited: ChannelMirrorEditPropagationInput
): Promise<void> {
  const patch = { content: edited.content, editedAt: edited.editedAt };
  if (edited.mirroredFromId) {
    await tx
      .update(channelMessages)
      .set(patch)
      .where(eq(channelMessages.id, edited.mirroredFromId));
    return;
  }
  await tx
    .update(channelMessages)
    .set(patch)
    .where(eq(channelMessages.mirroredFromId, edited.id));
}

async function updateChannelMessageContent(
  input: UpdateChannelMessageContentInput,
  handle: Handle = db
): Promise<void> {
  await handle.transaction(async (tx) => {
    const [row] = await tx
      .update(channelMessages)
      .set({
        content: input.content,
        editedAt: input.editedAt,
        ...(input.aiMeta !== undefined ? { aiMeta: input.aiMeta } : {}),
      })
      .where(eq(channelMessages.id, input.messageId))
      .returning({
        id: channelMessages.id,
        mirroredFromId: channelMessages.mirroredFromId,
      });

    if (!row) return;

    await propagateChannelMirrorEdit(tx, {
      id: row.id,
      content: input.content,
      editedAt: input.editedAt,
      mirroredFromId: row.mirroredFromId,
    });
  });
}

/** Flips a message's `isActive`; 0 when it already was that way, so a repeated delete or restore does nothing. */
async function setChannelMessageActive(messageId: string, isActive: boolean, handle: Handle): Promise<number> {
  return handle.transaction(async (tx) => {
    const result = await tx
      .update(channelMessages)
      .set({ isActive })
      .where(
        and(
          eq(channelMessages.id, messageId),
          eq(channelMessages.isActive, !isActive)
        )
      )
      .returning({ parentId: channelMessages.parentId });

    const parentId = result[0]?.parentId;
    if (parentId) await recomputeThread(tx, parentId);

    return result.length;
  });
}

const softDeleteChannelMessage = (messageId: string, handle: Handle = db): Promise<number> =>
  setChannelMessageActive(messageId, false, handle);

const restoreChannelMessage = (messageId: string, handle: Handle = db): Promise<number> =>
  setChannelMessageActive(messageId, true, handle);

export interface ChannelReactionInput {
  messageId: string;
  userId: string;
  emoji: string;
}

async function addChannelReaction(
  input: ChannelReactionInput
): Promise<ChannelReactionRow> {
  const [row] = await db
    .insert(channelMessageReactions)
    .values({
      messageId: input.messageId,
      userId: input.userId,
      emoji: input.emoji,
    })
    .returning();
  return row;
}

async function loadChannelReactionWithUser(reactionId: string) {
  const row = await db.query.channelMessageReactions.findFirst({
    where: eq(channelMessageReactions.id, reactionId),
    with: {
      user: {
        columns: {
          id: true,
          name: true,
          accountType: true,
        },
      },
    },
  });
  // Decrypt the reactor's name PII at the edge (GDPR #965).
  if (row?.user && row.user.name != null) {
    row.user.name = await decryptField(row.user.name);
  }
  return row;
}

async function removeChannelReaction(
  input: ChannelReactionInput
): Promise<number> {
  const result = await db
    .delete(channelMessageReactions)
    .where(
      and(
        eq(channelMessageReactions.messageId, input.messageId),
        eq(channelMessageReactions.userId, input.userId),
        eq(channelMessageReactions.emoji, input.emoji)
      )
    )
    .returning({ id: channelMessageReactions.id });
  return result.length;
}

// ---------------------------------------------------------------------------
// Thread reply helpers
// ---------------------------------------------------------------------------

export interface InsertChannelThreadReplyInput {
  parentId: string;
  pageId: string;
  userId: string;
  content: string;
  attachments: MessageAttachmentInput[];
  alsoSendToParent?: boolean;
  // Optional aiMeta passthrough — agent-authored replies (mention responder)
  // need senderType + senderName so the rendered row reads "AgentTitle (User)"
  // instead of the user's display name. Auto-follow logic is unchanged: PR 3
  // upserts (parentAuthor, replier) regardless of aiMeta, and aiMeta only
  // affects how the reply itself is shown.
  aiMeta?: ChannelMessageAiMeta | null;
}

export type InsertChannelThreadReplyResult =
  | {
      kind: 'ok';
      reply: ChannelMessageRow;
      mirror: ChannelMessageRow | null;
      rootId: string;
      replyCount: number;
      lastReplyAt: Date;
    }
  | { kind: 'parent_not_found' }
  | { kind: 'parent_wrong_page' }
  | { kind: 'parent_not_top_level' }
  | { kind: 'not_found' }
  | { kind: 'too_many_attachments' };

/**
 * Locks the parent row, then (if anything is attached) the file rows via
 * `lockAndValidateChannelAttachments`, before inserting the reply and its
 * optional `alsoSendToParent` mirror — all inside one transaction. Mirrors
 * `insertDmThreadReply`'s lock ordering (parent -> files); channels have no
 * `fileConversations`-equivalent link table, so there's nothing to lock
 * beyond the files themselves. The lock is taken once and covers both the
 * reply and the mirror row, since both reference the same input.attachments
 * inside this same transaction.
 */
async function insertChannelThreadReply(
  input: InsertChannelThreadReplyInput
): Promise<InsertChannelThreadReplyResult> {
  if (input.attachments.length > MAX_MESSAGE_ATTACHMENTS) {
    return { kind: 'too_many_attachments' };
  }

  return db.transaction(async (tx) => {
    // SELECT ... FOR UPDATE locks the parent row for the rest of this tx so a
    // concurrent softDeleteChannelMessage(parentId) blocks until our INSERT and
    // replyCount UPDATE commit. Without this lock, the parent could flip
    // isActive=false between validation and INSERT, leaving an orphaned reply
    // attached to a tombstoned parent.
    const [parent] = await tx
      .select({
        id: channelMessages.id,
        pageId: channelMessages.pageId,
        parentId: channelMessages.parentId,
        userId: channelMessages.userId,
        isActive: channelMessages.isActive,
      })
      .from(channelMessages)
      .where(eq(channelMessages.id, input.parentId))
      .for('update');

    if (!parent || !parent.isActive) {
      return { kind: 'parent_not_found' };
    }
    if (parent.pageId !== input.pageId) {
      return { kind: 'parent_wrong_page' };
    }
    if (parent.parentId !== null) {
      return { kind: 'parent_not_top_level' };
    }

    if (input.attachments.length > 0) {
      const check = await lockAndValidateChannelAttachments(
        tx,
        input.attachments.map((a) => a.fileId)
      );
      if (check.kind !== 'ok') {
        return check;
      }
    }

    const [reply] = await tx
      .insert(channelMessages)
      .values({
        pageId: input.pageId,
        userId: input.userId,
        content: input.content,
        fileId: input.attachments[0]?.fileId ?? null,
        attachmentMeta: input.attachments[0]?.attachmentMeta ?? null,
        parentId: input.parentId,
        aiMeta: input.aiMeta ?? undefined,
      })
      .returning();

    await insertChannelAttachmentRows(tx, reply.id, input.attachments);

    const [updatedParent] = await tx
      .update(channelMessages)
      .set({
        replyCount: sql`${channelMessages.replyCount} + 1`,
        lastReplyAt: reply.createdAt,
      })
      .where(eq(channelMessages.id, input.parentId))
      .returning({
        replyCount: channelMessages.replyCount,
        lastReplyAt: channelMessages.lastReplyAt,
      });

    // Dedupe parent author + replier so onConflictDoNothing never sees two
    // identical rows in the same INSERT (Postgres rejects that even with
    // onConflictDoNothing in some driver paths).
    const followerRows =
      parent.userId === input.userId
        ? [{ rootMessageId: input.parentId, userId: input.userId }]
        : [
            { rootMessageId: input.parentId, userId: parent.userId },
            { rootMessageId: input.parentId, userId: input.userId },
          ];

    await tx
      .insert(channelThreadFollowers)
      .values(followerRows)
      .onConflictDoNothing();

    let mirror: ChannelMessageRow | null = null;
    if (input.alsoSendToParent) {
      const [mirrorRow] = await tx
        .insert(channelMessages)
        .values({
          pageId: input.pageId,
          userId: input.userId,
          content: input.content,
          fileId: input.attachments[0]?.fileId ?? null,
          attachmentMeta: input.attachments[0]?.attachmentMeta ?? null,
          mirroredFromId: reply.id,
        })
        .returning();
      // The mirror is a distinct message row, so it needs its own attachment
      // rows — the same files, in the same display order.
      await insertChannelAttachmentRows(tx, mirrorRow.id, input.attachments);
      mirror = mirrorRow;
    }

    return {
      kind: 'ok',
      reply,
      mirror,
      rootId: input.parentId,
      replyCount: updatedParent.replyCount,
      // We just SET lastReplyAt = reply.createdAt above, so the RETURNING value
      // is non-null. Falling back to reply.createdAt makes that explicit
      // instead of relying on a non-null assertion.
      lastReplyAt: updatedParent.lastReplyAt ?? reply.createdAt,
    };
  });
}

export interface ListChannelThreadRepliesInput {
  rootId: string;
  limit: number;
  /** Runs from the newest reply back, instead of from the oldest on. */
  newestFirst?: boolean;
  /** The last reply of the page before this one: only those past it are returned. */
  cursor?: MessageCursor;
}

async function listChannelThreadReplies(
  input: ListChannelThreadRepliesInput
) {
  const conditions = [
    eq(channelMessages.parentId, input.rootId),
    eq(channelMessages.isActive, true),
  ];

  if (input.cursor) {
    conditions.push((input.newestFirst ? beforeCursor : afterCursor)(channelMessages, input.cursor)!);
  }

  const direction = input.newestFirst ? desc : asc;

  const rows = await db.query.channelMessages.findMany({
    where: and(...conditions),
    with: messageWith,
    extras: { cursor: cursorOf(channelMessages) },
    orderBy: [direction(channelMessages.createdAt), direction(channelMessages.id)],
    limit: input.limit,
  });
  await Promise.all(rows.map(decryptMessageRowPii));
  return rows;
}

async function addChannelThreadFollower(
  rootId: string,
  userId: string
): Promise<void> {
  await db
    .insert(channelThreadFollowers)
    .values({ rootMessageId: rootId, userId })
    .onConflictDoNothing();
}

async function removeChannelThreadFollower(
  rootId: string,
  userId: string
): Promise<void> {
  await db
    .delete(channelThreadFollowers)
    .where(
      and(
        eq(channelThreadFollowers.rootMessageId, rootId),
        eq(channelThreadFollowers.userId, userId)
      )
    );
}

async function listChannelThreadFollowers(rootId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: channelThreadFollowers.userId })
    .from(channelThreadFollowers)
    .where(eq(channelThreadFollowers.rootMessageId, rootId));
  return rows.map((row) => row.userId);
}

/**
 * Moves the user's read watermark back to just before the newest top-level post by someone else (or
 * an agent), so that post reads as unread again. Returns how many messages are unread afterwards, by
 * the rule /api/inbox and /api/sidebar/badges count with; 0 when nobody else has posted.
 *
 * The watermark only ever moves back: a user with no row has read nothing, and one already behind
 * that post has it unread, so neither is touched. It lands a whole millisecond before the post
 * because clients compare the two as JS Dates, which drop Postgres's microseconds.
 */
async function markChannelUnread(input: { userId: string; channelId: string }): Promise<number> {
  const { userId, channelId } = input;
  const incoming = sql`
    cm."pageId" = ${channelId}
    AND cm."isActive" = true
    AND (cm."userId" != ${userId} OR cm."aiMeta"->>'senderType' = 'agent')
  `;
  return db.transaction(async (tx) => {
    await tx.execute(sql`
      UPDATE channel_read_status crs
      SET "lastReadAt" = latest."createdAt" - INTERVAL '1 millisecond'
      FROM (
        SELECT cm."createdAt"
        FROM channel_messages cm
        WHERE ${incoming} AND cm."parentId" IS NULL
        ORDER BY cm."createdAt" DESC
        LIMIT 1
      ) latest
      WHERE crs."userId" = ${userId}
        AND crs."channelId" = ${channelId}
        AND crs."lastReadAt" >= latest."createdAt"
    `);
    const { rows } = await tx.execute<{ unread_count: string }>(sql`
      SELECT COUNT(*) AS unread_count
      FROM channel_messages cm
      WHERE ${incoming}
        AND cm."createdAt" > COALESCE(
          (SELECT crs."lastReadAt" FROM channel_read_status crs WHERE crs."channelId" = ${channelId} AND crs."userId" = ${userId}),
          '1970-01-01'::timestamp
        )
    `);
    return Number(rows[0]?.unread_count ?? 0);
  });
}

export const channelMessageRepository = {
  listChannelMessages,
  findChannelMessageInPage,
  loadChannelMessageWithRelations,
  insertChannelMessageWithAttachment,
  upsertChannelReadStatus,
  findChannelLastReadAt,
  markChannelUnread,
  updateChannelMessageContent,
  softDeleteChannelMessage,
  restoreChannelMessage,
  addChannelReaction,
  loadChannelReactionWithUser,
  removeChannelReaction,
  insertChannelThreadReply,
  listChannelThreadReplies,
  addChannelThreadFollower,
  removeChannelThreadFollower,
  listChannelThreadFollowers,
};
