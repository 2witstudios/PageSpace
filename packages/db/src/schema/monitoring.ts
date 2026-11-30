/**
 * Database schema for monitoring, logging, and analytics
 */

import {
  pgTable,
  text,
  timestamp,
  integer,
  boolean,
  jsonb,
  index,
  uniqueIndex,
  real,
  pgEnum,
  check,
  bigserial,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { users } from './auth';
import { drives, pages } from './core';

// Enums
export const logLevelEnum = pgEnum('log_level', ['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
export const httpMethodEnum = pgEnum('http_method', ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']);
/**
 * System logs - structured application logs
 */
export const systemLogs = pgTable('system_logs', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  timestamp: timestamp('timestamp', { mode: 'date' }).defaultNow().notNull(),
  level: logLevelEnum('level').notNull(),
  message: text('message').notNull(),
  category: text('category'), // auth, api, ai, database, etc.
  
  // Context
  userId: text('user_id'),
  sessionId: text('session_id'),
  requestId: text('request_id'),
  driveId: text('drive_id'),
  pageId: text('page_id'),
  
  // Request context
  endpoint: text('endpoint'),
  method: httpMethodEnum('method'),
  ip: text('ip'),
  userAgent: text('user_agent'),
  
  // Error details
  errorName: text('error_name'),
  errorMessage: text('error_message'),
  errorStack: text('error_stack'),
  
  // Performance
  duration: integer('duration'), // milliseconds
  memoryUsed: integer('memory_used'), // MB
  memoryTotal: integer('memory_total'), // MB
  
  // Additional metadata
  metadata: jsonb('metadata'),
  hostname: text('hostname'),
  pid: integer('pid'),
  version: text('version'),
}, (table) => ({
  timestampIdx: index('idx_system_logs_timestamp').on(table.timestamp),
  levelIdx: index('idx_system_logs_level').on(table.level),
  categoryIdx: index('idx_system_logs_category').on(table.category),
  userIdIdx: index('idx_system_logs_user_id').on(table.userId),
  requestIdIdx: index('idx_system_logs_request_id').on(table.requestId),
  errorIdx: index('idx_system_logs_error').on(table.errorName, table.timestamp),
}));

/**
 * API metrics - track all API requests
 */
export const apiMetrics = pgTable('api_metrics', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  timestamp: timestamp('timestamp', { mode: 'date' }).defaultNow().notNull(),
  
  // Request details
  endpoint: text('endpoint').notNull(),
  method: httpMethodEnum('method').notNull(),
  statusCode: integer('status_code').notNull(),
  
  // Performance
  duration: integer('duration').notNull(), // milliseconds
  requestSize: integer('request_size'), // bytes
  responseSize: integer('response_size'), // bytes
  
  // User context
  userId: text('user_id'),
  sessionId: text('session_id'),
  ip: text('ip'),
  userAgent: text('user_agent'),
  
  // Additional details
  error: text('error'),
  requestId: text('request_id'),
  
  // Caching
  cacheHit: boolean('cache_hit').default(false),
  cacheKey: text('cache_key'),
}, (table) => ({
  timestampIdx: index('idx_api_metrics_timestamp').on(table.timestamp),
  endpointIdx: index('idx_api_metrics_endpoint').on(table.endpoint, table.timestamp),
  userIdIdx: index('idx_api_metrics_user_id').on(table.userId, table.timestamp),
  statusCodeIdx: index('idx_api_metrics_status').on(table.statusCode, table.timestamp),
  durationIdx: index('idx_api_metrics_duration').on(table.duration),
}));

/**
 * User activities - track user interactions
 */
export const userActivities = pgTable('user_activities', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  timestamp: timestamp('timestamp', { mode: 'date' }).defaultNow().notNull(),
  
  // User
  userId: text('user_id').notNull(),
  sessionId: text('session_id'),
  
  // Activity
  action: text('action').notNull(), // create, read, update, delete, share, etc.
  resource: text('resource'), // page, drive, group, etc.
  resourceId: text('resource_id'),
  
  // Context
  driveId: text('drive_id'),
  pageId: text('page_id'),
  
  // Details
  metadata: jsonb('metadata'),
  ip: text('ip'),
  userAgent: text('user_agent'),
}, (table) => ({
  timestampIdx: index('idx_user_activities_timestamp').on(table.timestamp),
  userIdIdx: index('idx_user_activities_user_id').on(table.userId, table.timestamp),
  actionIdx: index('idx_user_activities_action').on(table.action, table.timestamp),
  resourceIdx: index('idx_user_activities_resource').on(table.resource, table.resourceId),
}));

/**
 * AI usage logs - track AI provider usage
 */
export const aiUsageLogs = pgTable('ai_usage_logs', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  timestamp: timestamp('timestamp', { mode: 'date' }).defaultNow().notNull(),
  
  // User
  userId: text('user_id').notNull(),
  sessionId: text('session_id'),
  
  // AI details
  provider: text('provider').notNull(), // openrouter, google, anthropic, openai, ollama
  model: text('model').notNull(),
  
  // Usage
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  totalTokens: integer('total_tokens'),
  
  // Cost
  cost: real('cost'), // in dollars
  currency: text('currency').default('USD'),
  
  // Performance
  duration: integer('duration'), // milliseconds
  streamingDuration: integer('streaming_duration'), // milliseconds
  
  // Context
  conversationId: text('conversation_id'),
  messageId: text('message_id'),
  pageId: text('page_id'),
  driveId: text('drive_id'),
  
  // Status
  success: boolean('success').default(true),
  error: text('error'),
  
  // Feature attribution — which product surface spent the credits (chat, pulse,
  // memory, voice, page_agent, workflow, integration, tool, other). Drives the
  // user-facing usage breakdown. Nullable for rows written before this column
  // existed; the breakdown query folds null/unknown into 'other'.
  source: text('source'),

  // WAL-5: the wallet this call was charged to. A soft link (no FK), like every id on
  // this table: usage logs are purged on retention and must never block a wallet delete.
  // Null on rows written before wallets existed.
  walletId: text('wallet_id'),

  // SPEND-10: the automation this call ran for when no person was present (a cron, a trigger, a
  // scheduled run, Zoom enrichment), a typed reference encoded only by lib billing/automation-attribution
  // (`workflow:<id>` | `zoom:<connectionId>`), so the drive lead sees spend by automation apart from its
  // creator. A soft link like walletId. Null for a person's own call, a channel mention or a manual Run.
  automationRef: text('automation_ref'),

  /**
   * WAL-6b fail closed: when a billable call's charge was first found to name no wallet. Never
   * charged; terminal for the backfill sweeps, and counted (partial index) on the admin billing
   * panel for an operator to reconcile. Null for every row that was charged or owed nothing.
   */
  unattributedAt: timestamp('unattributed_at', { mode: 'date', withTimezone: true }),

  /**
   * BYOK: whose provider key paid for this call upstream. 'managed' = PageSpace's deployment key
   * (billed in credits); 'user_key' = the person's own OpenRouter key through the credential plane
   * (never billed in credits, never reconciled against PageSpace's OpenRouter account).
   */
  keySource: text('key_source').default('managed').notNull(),

  // Metadata
  metadata: jsonb('metadata'),

  // Data retention
  expiresAt: timestamp('expires_at', { mode: 'date' }),

  // Context tracking - track actual conversation context vs billing tokens
  contextMessages: jsonb('context_messages'), // Array of message IDs included in this call's context
  contextSize: integer('context_size'), // Actual tokens in context (input + system prompt + tools)
  systemPromptTokens: integer('system_prompt_tokens'), // Tokens used by system prompt
  toolDefinitionTokens: integer('tool_definition_tokens'), // Tokens used by tool schemas
  conversationTokens: integer('conversation_tokens'), // Tokens from actual messages
  messageCount: integer('message_count'), // Number of messages in context
  wasTruncated: boolean('was_truncated').default(false), // Whether context was truncated
  truncationStrategy: text('truncation_strategy'), // 'none' | 'oldest_first' | 'smart'

  // Async cost reconcile (OpenRouter only). Set to 'pending' at write time when the row
  // carries OpenRouter generation id(s) in metadata.generationIds and was billed on the
  // returned cost; the reconcile cron fetches the authoritative /generation cost, corrects
  // billing drift, and marks the row 'reconciled' / 'unavailable' (generation never
  // resolved) / 'skipped'. NULL = not an OpenRouter row, never reconciled. The other rows
  // stay NULL so the partial index below only tracks the small reconcile backlog.
  reconcileStatus: text('reconcile_status'), // null | 'pending' | 'reconciled' | 'unavailable' | 'skipped'
  reconcileAttempts: integer('reconcile_attempts').default(0).notNull(),
  reconciledAt: timestamp('reconciled_at', { mode: 'date' }),
}, (table) => ({
  timestampIdx: index('idx_ai_usage_timestamp').on(table.timestamp),
  userIdIdx: index('idx_ai_usage_user_id').on(table.userId, table.timestamp),
  userSourceIdx: index('idx_ai_usage_user_source').on(table.userId, table.source, table.timestamp),
  providerIdx: index('idx_ai_usage_provider').on(table.provider, table.model, table.timestamp),
  costIdx: index('idx_ai_usage_cost').on(table.cost),
  conversationIdx: index('idx_ai_usage_conversation').on(table.conversationId),
  conversationContextIdx: index('idx_ai_usage_context').on(table.conversationId, table.timestamp),
  contextSizeIdx: index('idx_ai_usage_context_size').on(table.contextSize),
  expiresAtIdx: index('idx_ai_usage_expires_at').on(table.expiresAt),
  // Partial: only the small set of rows awaiting cost reconcile, so the cron's
  // selection scan stays cheap as the table grows.
  reconcileIdx: index('idx_ai_usage_reconcile')
    .on(table.reconcileStatus, table.timestamp)
    .where(sql`reconcile_status = 'pending'`),
  // Partial: only the (rare) unattributed rows, so the admin panel's count never scans the log.
  unattributedIdx: index('idx_ai_usage_unattributed')
    .on(table.unattributedAt)
    .where(sql`unattributed_at IS NOT NULL`),
}));

/**
 * Error logs - detailed error tracking
 */
export const errorLogs = pgTable('error_logs', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  timestamp: timestamp('timestamp', { mode: 'date' }).defaultNow().notNull(),
  
  // Error details
  name: text('name').notNull(),
  message: text('message').notNull(),
  stack: text('stack'),
  
  // Context
  userId: text('user_id'),
  sessionId: text('session_id'),
  requestId: text('request_id'),
  
  // Location
  endpoint: text('endpoint'),
  method: httpMethodEnum('method'),
  file: text('file'),
  line: integer('line'),
  column: integer('column'),
  
  // Additional
  ip: text('ip'),
  userAgent: text('user_agent'),
  metadata: jsonb('metadata'),
  
  // Resolution
  resolved: boolean('resolved').default(false),
  resolvedAt: timestamp('resolved_at', { mode: 'date' }),
  resolvedBy: text('resolved_by'),
  resolution: text('resolution'),
}, (table) => ({
  timestampIdx: index('idx_errors_timestamp').on(table.timestamp),
  nameIdx: index('idx_errors_name').on(table.name, table.timestamp),
  userIdIdx: index('idx_errors_user_id').on(table.userId),
  resolvedIdx: index('idx_errors_resolved').on(table.resolved),
  endpointIdx: index('idx_errors_endpoint').on(table.endpoint),
}));

/**
 * Error resolution workflow (#890 Phase 3). Post-cutover the error rows
 * themselves live in immutable ClickHouse, so the mutable resolved-flag
 * workflow is keyed off-row here in main PG by the error row's stable id
 * (same id space for CH rows and legacy PG error_logs rows). Readers fetch
 * error rows from their store and merge these rows in app code — the two
 * stores are never SQL-joined; the resolve action writes only this table.
 */
export const errorResolutions = pgTable('error_resolutions', {
  errorId: text('error_id').primaryKey(),
  resolved: boolean('resolved').default(true).notNull(),
  resolvedAt: timestamp('resolved_at', { mode: 'date' }).defaultNow().notNull(),
  resolvedBy: text('resolved_by'),
  resolution: text('resolution'),
});

// `activity_operation` is a text column, not an enum. The column stores values
// constrained at the TS layer via the ActivityOperation string-literal union in
// packages/lib/src/monitoring/activity-logger.ts. DB-level enum constraint was
// dropped in migration 0105 to preserve the tamper-evident hash chain when
// removing legacy values (any DELETE or UPDATE breaks computeLogHash / chain-link
// verification).

export const contentFormatEnum = pgEnum('content_format', ['text', 'html', 'json', 'tiptap']);
export const activityChangeGroupTypeEnum = pgEnum('activity_change_group_type', [
  'user',
  'ai',
  'automation',
  'system',
]);

export const activityResourceEnum = pgEnum('activity_resource', [
  'page',
  'drive',
  'permission',
  'agent',
  // New resource types
  'user',
  'member',
  'role',
  'file',
  'token',
  'device',
  // Message resource (Tier 1)
  'message',
  // AI conversation resource
  'conversation'
]);

/**
 * Activity logs - comprehensive audit trail for all user operations
 * Designed for enterprise auditability with future rollback support
 */
export const activityLogs = pgTable('activity_logs', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  timestamp: timestamp('timestamp', { mode: 'date' }).defaultNow().notNull(),

  // Actor (who performed the action)
  // Note: Using 'set null' to preserve audit trail if user is deleted (SOX/GDPR compliance)
  userId: text('userId').references(() => users.id, { onDelete: 'set null' }),
  // Denormalized actor info - snapshot at write time for audit trail preservation
  // Default 'legacy@unknown' is for migration of existing records only - app layer enforces this field
  actorEmail: text('actorEmail').default('legacy@unknown').notNull(),
  actorDisplayName: text('actorDisplayName'),

  // AI Attribution
  isAiGenerated: boolean('isAiGenerated').default(false).notNull(),
  aiProvider: text('aiProvider'),
  aiModel: text('aiModel'),
  aiConversationId: text('aiConversationId'),

  // Target resource
  operation: text('operation').notNull(),
  resourceType: activityResourceEnum('resourceType').notNull(),
  resourceId: text('resourceId').notNull(),
  resourceTitle: text('resourceTitle'),

  // Hierarchical context (for filtering)
  // Note: Using 'set null' to preserve audit trail if drive/page is hard-deleted
  driveId: text('driveId').references(() => drives.id, { onDelete: 'set null' }),
  pageId: text('pageId').references(() => pages.id, { onDelete: 'set null' }),

  // Content snapshot for rollback support - unbounded text
  // TODO: Consider compression or external storage for very large content
  contentSnapshot: text('contentSnapshot'),
  contentFormat: contentFormatEnum('contentFormat'), // For proper content parsing during rollback
  contentRef: text('contentRef'), // Content-addressed snapshot ref (preferred for large content)
  contentSize: integer('contentSize'),

  // Rollback tracking - denormalized source info for audit trail preservation
  // Note: rollbackFromActivityId intentionally has no FK constraint to allow rollback
  // provenance to survive source activity deletion (retention policies, compliance)
  rollbackFromActivityId: text('rollbackFromActivityId'),
  rollbackSourceOperation: text('rollbackSourceOperation'), // Snapshot of source activity operation
  rollbackSourceTimestamp: timestamp('rollbackSourceTimestamp', { mode: 'date' }), // Snapshot of source activity timestamp
  rollbackSourceTitle: text('rollbackSourceTitle'), // Snapshot of source resource title

  // Change details
  updatedFields: jsonb('updatedFields').$type<string[]>(),
  previousValues: jsonb('previousValues').$type<Record<string, unknown>>(),
  newValues: jsonb('newValues').$type<Record<string, unknown>>(),
  metadata: jsonb('metadata').$type<Record<string, unknown>>(),

  // Deterministic event stream fields (optional for non-page resources)
  streamId: text('streamId'),
  streamSeq: integer('streamSeq'),
  changeGroupId: text('changeGroupId'),
  changeGroupType: activityChangeGroupTypeEnum('changeGroupType'),
  stateHashBefore: text('stateHashBefore'),
  stateHashAfter: text('stateHashAfter'),

  // GDPR Art 30 record-of-processing fields (nullable for backfill safety).
  // Populated on write by the activity-log edge from a pure classifier
  // (classifyProcessing) so each row carries its lawful-basis / category /
  // retention / recipient metadata for the record of processing activities.
  dataCategory: text('dataCategory'),        // e.g. 'content', 'identity', 'usage_metadata'
  legalBasis: text('legalBasis'),            // e.g. 'contract', 'legitimate_interest', 'consent'
  retentionPolicy: text('retentionPolicy'),  // human/policy ref e.g. 'account_lifetime', '90d'
  recipients: jsonb('recipients').$type<string[]>(), // categories of recipients (Art 30(1)(d))

  // Retention management
  isArchived: boolean('isArchived').default(false).notNull(),

  // BIGSERIAL for commit-order predecessor lookup — timestamps are pre-assigned before the advisory lock.
  chainSeq: bigserial('chainSeq', { mode: 'number' }).notNull(),

  // Hash chain fields for tamper-evidence (Advanced Audit Logging)
  previousLogHash: text('previousLogHash'),  // Hash of previous log entry (null for first entry in chain)
  logHash: text('logHash'),  // SHA-256 hash of current entry
  chainSeed: text('chainSeed'),  // Initial seed for hash chain verification (only set on first entry)
}, (table) => ({
  // Bounds the INLINE snapshot only. When content is offloaded to the blob
  // store, `contentRef` points at it and `contentSize` describes that external
  // object, which is legitimately unbounded — a 1MB+ sheet doc would otherwise
  // fail this CHECK and roll back the user's page write (the activity insert
  // shares the mutation transaction). See prepareActivityInsert, which drops an
  // oversized `contentSnapshot` app-side.
  contentSizeLimit: check(
    'activity_logs_content_size_limit',
    sql`${table.contentRef} IS NOT NULL OR ${table.contentSize} IS NULL OR ${table.contentSize} <= 1048576`
  ),
  streamPair: check('activity_logs_stream_pair', sql`(${table.streamId} IS NULL) = (${table.streamSeq} IS NULL)`),
  changeGroupPair: check('activity_logs_change_group_pair', sql`(${table.changeGroupId} IS NULL) = (${table.changeGroupType} IS NULL)`),
  timestampIdx: index('idx_activity_logs_timestamp').on(table.timestamp),
  userTimestampIdx: index('idx_activity_logs_user_timestamp').on(table.userId, table.timestamp),
  driveTimestampIdx: index('idx_activity_logs_drive_timestamp').on(table.driveId, table.timestamp),
  pageTimestampIdx: index('idx_activity_logs_page_timestamp').on(table.pageId, table.timestamp),
  archivedIdx: index('idx_activity_logs_archived').on(table.isArchived),
  rollbackFromActivityIdIdx: index('idx_activity_logs_rollback_from').on(table.rollbackFromActivityId),
  streamIdx: index('idx_activity_logs_stream').on(table.streamId, table.streamSeq).where(sql`${table.streamId} IS NOT NULL`),
  changeGroupIdx: index('idx_activity_logs_change_group').on(table.changeGroupId).where(sql`${table.changeGroupId} IS NOT NULL`),
  logHashIdx: index('idx_activity_logs_log_hash').on(table.logHash).where(sql`${table.logHash} IS NOT NULL`),
  // Predecessor lookup (ORDER BY chainSeq DESC LIMIT 1 inside advisory lock)
  chainSeqIdx: index('idx_activity_logs_chain_seq').on(table.chainSeq),
}));

/**
 * Relations for activity logs
 */
export const activityLogsRelations = relations(activityLogs, ({ one }) => ({
  user: one(users, {
    fields: [activityLogs.userId],
    references: [users.id],
  }),
  drive: one(drives, {
    fields: [activityLogs.driveId],
    references: [drives.id],
  }),
  page: one(pages, {
    fields: [activityLogs.pageId],
    references: [pages.id],
  }),
}));

/**
 * SIEM delivery cursors - tracks the last audit event delivered per source
 * Used by the processor's SIEM delivery worker for cursor-based polling
 */
export const siemDeliveryCursors = pgTable('siem_delivery_cursors', {
  id: text('id').primaryKey(), // e.g. 'activity_logs', 'security_audit', 'integration_audit'
  lastDeliveredId: text('lastDeliveredId'),
  lastDeliveredAt: timestamp('lastDeliveredAt', { mode: 'date' }),
  lastError: text('lastError'),
  lastErrorAt: timestamp('lastErrorAt', { mode: 'date' }),
  deliveryCount: integer('deliveryCount').default(0).notNull(),
  updatedAt: timestamp('updatedAt', { mode: 'date' }).defaultNow().notNull(),
}, (table) => ({
  deliveredCursorPair: check(
    'siem_delivery_cursors_delivered_cursor_pair',
    sql`(${table.lastDeliveredId} IS NULL) = (${table.lastDeliveredAt} IS NULL)`
  ),
}));

/**
 * SIEM delivery receipts — durable attestation that a given audit event was
 * shipped to the configured SIEM in a specific delivery batch, with optional
 * ack timestamp when the receiver echoed the X-PageSpace-Delivery-Id header
 * back in X-PageSpace-Delivery-Ack.
 *
 * One row per (deliveryId, source). A single worker run generates a single
 * deliveryId but can produce up to N receipts — one per source present in the
 * delivered prefix — because the merged batch interleaves sources and each
 * source has its own temporal range and count. `receiptId` is a surrogate row
 * id so `deliveryId` can safely repeat across sources; the uniqueness invariant
 * is enforced by siem_delivery_receipts_delivery_source_unique.
 */
export const siemDeliveryReceipts = pgTable('siem_delivery_receipts', {
  receiptId: text('receiptId').primaryKey().$defaultFn(() => createId()),
  deliveryId: text('deliveryId').notNull(),
  source: text('source').notNull(), // 'activity_logs' | 'security_audit_log'
  firstEntryId: text('firstEntryId').notNull(),
  lastEntryId: text('lastEntryId').notNull(),
  firstEntryTimestamp: timestamp('firstEntryTimestamp', { mode: 'date' }).notNull(),
  lastEntryTimestamp: timestamp('lastEntryTimestamp', { mode: 'date' }).notNull(),
  entryCount: integer('entryCount').notNull(),
  deliveredAt: timestamp('deliveredAt', { mode: 'date' }).notNull(),
  webhookStatus: integer('webhookStatus'),
  webhookResponseHash: text('webhookResponseHash'),
  ackReceivedAt: timestamp('ackReceivedAt', { mode: 'date' }),
  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
}, (table) => ({
  deliverySourceUnique: uniqueIndex('siem_delivery_receipts_delivery_source_unique').on(table.deliveryId, table.source),
  deliveryIdIdx: index('idx_siem_receipts_delivery_id').on(table.deliveryId),
  firstEntryIdx: index('idx_siem_receipts_first_entry').on(table.firstEntryId),
  lastEntryIdx: index('idx_siem_receipts_last_entry').on(table.lastEntryId),
  deliveredAtIdx: index('idx_siem_receipts_delivered_at').on(table.deliveredAt),
  // Covers the /siem/receipts lookup: WHERE source = $1 AND
  // firstEntryTimestamp <= $2 AND lastEntryTimestamp >= $2. The leading source
  // column lets the index scan to the per-source slice immediately and the
  // timestamp boundary scan walks only that slice.
  entryRangeBySourceIdx: index('idx_siem_receipts_source_range').on(
    table.source,
    table.firstEntryTimestamp,
    table.lastEntryTimestamp,
  ),
}));

