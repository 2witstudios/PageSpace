import { pgTable, text, timestamp, bigint, boolean, integer, index, jsonb, primaryKey } from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { drives, pages } from './core';
import { users } from './auth';
import { dmConversations } from './social';

export interface AttachmentMeta {
  originalName: string;
  size: number;
  mimeType: string;
  contentHash: string;
}

export const files = pgTable('files', {
  id: text('id').primaryKey(),
  driveId: text('driveId').references(() => drives.id, { onDelete: 'cascade' }),
  sizeBytes: bigint('sizeBytes', { mode: 'number' }).notNull(),
  mimeType: text('mimeType'),
  storagePath: text('storagePath'),
  checksumVersion: integer('checksumVersion').default(1).notNull(),
  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updatedAt', { mode: 'date' }).defaultNow().notNull().$onUpdate(() => new Date()),
  createdBy: text('createdBy').references(() => users.id, { onDelete: 'set null' }),
  lastAccessedAt: timestamp('lastAccessedAt', { mode: 'date' }),
}, (table) => ({
  driveIdx: index('files_drive_id_idx').on(table.driveId),
}));

export const filePages = pgTable('file_pages', {
  fileId: text('fileId')
    .notNull()
    .references(() => files.id, { onDelete: 'cascade' }),
  pageId: text('pageId')
    .notNull()
    .references(() => pages.id, { onDelete: 'cascade' }),
  linkedBy: text('linkedBy').references(() => users.id, { onDelete: 'set null' }),
  linkedAt: timestamp('linkedAt', { mode: 'date' }).defaultNow().notNull(),
  linkSource: text('linkSource'),
}, (table) => ({
  pk: primaryKey({ columns: [table.fileId, table.pageId] }),
  fileIdx: index('file_pages_file_id_idx').on(table.fileId),
  pageIdx: index('file_pages_page_id_idx').on(table.pageId),
}));

export const fileConversations = pgTable('file_conversations', {
  fileId: text('fileId')
    .notNull()
    .references(() => files.id, { onDelete: 'cascade' }),
  conversationId: text('conversationId')
    .notNull()
    .references(() => dmConversations.id, { onDelete: 'cascade' }),
  linkedBy: text('linkedBy').references(() => users.id, { onDelete: 'set null' }),
  linkedAt: timestamp('linkedAt', { mode: 'date' }).defaultNow().notNull(),
  linkSource: text('linkSource'),
}, (table) => ({
  pk: primaryKey({ columns: [table.fileId, table.conversationId] }),
  fileIdx: index('file_conversations_file_id_idx').on(table.fileId),
  conversationIdx: index('file_conversations_conversation_id_idx').on(table.conversationId),
}));

/** What a multipart upload becomes once its bytes are checked. */
export type PendingUploadTarget =
  | {
      type: 'drive';
      driveId: string;
      title: string;
      parentId: string | null;
      position: 'before' | 'after' | null;
      afterNodeId: string | null;
    }
  /** A channel attachment. */
  | { type: 'page'; pageId: string; driveId: string }
  /** A DM attachment. */
  | { type: 'conversation'; conversationId: string };

/**
 * uploading: the client is sending parts. verifying: every part is in storage and
 * the processor is checking the file. The other two are final.
 */
export type PendingUploadStatus = 'uploading' | 'verifying' | 'done' | 'failed';

/**
 * One row per presign-reserved in-flight upload (#2154). Replaces the old
 * users.activeUploads counter: the per-user concurrent-upload limit is derived
 * by counting this user's rows with expiresAt > now(), so a process restart
 * between presign and complete can never leak a permanent +1 — an orphaned row
 * simply expires. Rows are deleted at complete/cancel/stale-sweep; expired
 * leftovers are reaped by the sweep-expired cron.
 *
 * A multipart upload (a large file) also keeps ALL its state here, so it survives
 * a web restart: `target` is set on those rows and null on single-PUT ones. Its
 * row outlives the upload for a day, for the client to read the outcome, and is
 * only removed once its parts are gone from storage: the row holds the upload ID
 * they can be removed by.
 */
export const pendingUploads = pgTable('pending_uploads', {
  /** The semaphore slot id (jobId) issued at presign. */
  id: text('id').primaryKey(),
  userId: text('userId')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  fileSize: bigint('fileSize', { mode: 'number' }).notNull(),
  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
  expiresAt: timestamp('expiresAt', { mode: 'date' }).notNull(),
  status: text('status').$type<PendingUploadStatus>().default('uploading').notNull(),
  target: jsonb('target').$type<PendingUploadTarget>(),
  /** Storage's ID for the multipart upload; null until storage has issued it. */
  storageUploadId: text('storageUploadId'),
  filename: text('filename'),
  mimeType: text('mimeType'),
  /** The drive-scoped token that started the upload: its own role is checked again, not only its owner's. */
  scopedTokenId: text('scopedTokenId'),
  /** Who the bytes will bill, so live reservations can be summed per payer. Exactly one is set. */
  payerUserId: text('payerUserId'),
  payerOrgId: text('payerOrgId'),
  /** What the uploader said its bytes are (PROOF_PATTERN, multipart-upload-core). Set at finish. */
  proof: text('proof'),
  /**
   * Set by the processor once it has read the file through, so a retry doesn't read it again.
   * On a single-PUT row: the file it is publishing.
   */
  contentHash: text('contentHash'),
  detectedMimeType: text('detectedMimeType'),
  /**
   * The check has put the bytes in their served place, and nothing needs them there yet.
   * Such a row is kept until the processor has removed them, or something does own them.
   */
  unownedCopy: boolean('unownedCopy').default(false).notNull(),
  /** While verifying: last sign of life from the queue or the worker. */
  heartbeatAt: timestamp('heartbeatAt', { mode: 'date' }),
  /** done: the page created, or the file attached. */
  resultId: text('resultId'),
  /** failed: a message for the uploader. */
  error: text('error'),
}, (table) => ({
  // Live-count query: WHERE userId = ? AND expiresAt > now()
  userExpiryIdx: index('pending_uploads_user_expires_idx').on(table.userId, table.expiresAt),
  // TTL sweep: DELETE WHERE expiresAt < now()
  expiryIdx: index('pending_uploads_expires_idx').on(table.expiresAt),
  // Reserved bytes per payer: WHERE payerX = ? AND expiresAt > now()
  payerUserIdx: index('pending_uploads_payer_user_idx').on(table.payerUserId),
  payerOrgIdx: index('pending_uploads_payer_org_idx').on(table.payerOrgId),
}));

export const pendingUploadsRelations = relations(pendingUploads, ({ one }) => ({
  user: one(users, {
    fields: [pendingUploads.userId],
    references: [users.id],
  }),
}));

export const filesRelations = relations(files, ({ one, many }) => ({
  drive: one(drives, {
    fields: [files.driveId],
    references: [drives.id],
  }),
  creator: one(users, {
    fields: [files.createdBy],
    references: [users.id],
  }),
  filePages: many(filePages),
  fileConversations: many(fileConversations),
}));

export const filePagesRelations = relations(filePages, ({ one }) => ({
  file: one(files, {
    fields: [filePages.fileId],
    references: [files.id],
  }),
  page: one(pages, {
    fields: [filePages.pageId],
    references: [pages.id],
  }),
  linker: one(users, {
    fields: [filePages.linkedBy],
    references: [users.id],
  }),
}));

export const fileConversationsRelations = relations(fileConversations, ({ one }) => ({
  file: one(files, {
    fields: [fileConversations.fileId],
    references: [files.id],
  }),
  conversation: one(dmConversations, {
    fields: [fileConversations.conversationId],
    references: [dmConversations.id],
  }),
  linker: one(users, {
    fields: [fileConversations.linkedBy],
    references: [users.id],
  }),
}));
