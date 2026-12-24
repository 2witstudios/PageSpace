/**
 * Database writer for Logger
 * Handles writing log entries to the database
 */

import { db } from '@pagespace/db/db';
import { systemLogs, apiMetrics, aiUsageLogs, errorLogs, userActivities } from '@pagespace/db/schema/monitoring';
import type { LogEntry, LogContext } from './logger';
import type { LogInput, HttpMethod } from './logger-types';
import { createId } from '@paralleldrive/cuid2';
import { isOnPrem } from '../deployment-mode';
import { trimReport } from '../observability/trim-addresses';
import { isClickHouseEnabled } from '../observability/clickhouse-client';
import {
  insertApiMetric,
  insertError,
  insertSystemLog,
  insertUserActivity,
} from '../observability/analytics-inserts';

// #890 Phase 3: when CLICKHOUSE_ENABLED='true', the 4 analytics tables
// (system_logs, api_metrics, user_activities, error_logs) write to ClickHouse
// via the buffered insert adapters and the main-PG write retires. Off (the
// default) leaves the PG path byte-identical. aiUsageLogs stays PG in both
// modes — billing joins + cost-reconcile UPDATEs (Phase 4 replicates via CDC).
// Readers stay on PG until leaf 3, so enabled mode has a transitional window
// where the admin UI shows only pre-cutover rows.

interface DatabaseLogEntry {
  id: string;
  timestamp: Date;
  level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
  message: string;
  category?: string;
  userId?: string;
  sessionId?: string;
  requestId?: string;
  driveId?: string;
  pageId?: string;
  endpoint?: string;
  method?: HttpMethod;
  ip?: string;
  userAgent?: string;
  errorName?: string;
  errorMessage?: string;
  errorStack?: string;
  duration?: number;
  memoryUsed?: number;
  memoryTotal?: number;
  metadata?: LogInput;
  hostname?: string;
  pid?: number;
  version?: string;
}

/**
 * Convert log entry to database format
 */
function convertToDbFormat(entry: LogEntry): DatabaseLogEntry {
  const dbEntry: DatabaseLogEntry = {
    id: createId(),
    timestamp: new Date(entry.timestamp),
    level: entry.level.toLowerCase() as DatabaseLogEntry['level'],
    message: entry.message,
    hostname: entry.hostname,
    pid: entry.pid,
    version: entry.version,
  };

  // Extract context
  if (entry.context) {
    dbEntry.userId = entry.context.userId;
    dbEntry.sessionId = entry.context.sessionId;
    dbEntry.requestId = entry.context.requestId;
    dbEntry.driveId = entry.context.driveId;
    dbEntry.pageId = entry.context.pageId;
    dbEntry.endpoint = entry.context.endpoint;
    dbEntry.method = entry.context.method as DatabaseLogEntry['method'];
    dbEntry.ip = entry.context.ip;
    dbEntry.userAgent = entry.context.userAgent;
    dbEntry.category = entry.context.category as string | undefined;
    
    // Remove duplicates from metadata
    const { 
      userId, sessionId, requestId, driveId, pageId, 
      endpoint, method, ip, userAgent, category, 
      ...remainingContext 
    } = entry.context;
    
    if (Object.keys(remainingContext).length > 0) {
      dbEntry.metadata = { ...dbEntry.metadata, ...remainingContext };
    }
  }

  // Extract error
  if (entry.error) {
    dbEntry.errorName = entry.error.name;
    dbEntry.errorMessage = entry.error.message;
    dbEntry.errorStack = entry.error.stack;
  }

  // Extract performance
  if (entry.performance) {
    dbEntry.duration = entry.performance.duration;
    dbEntry.memoryUsed = entry.performance.memory?.used;
    dbEntry.memoryTotal = entry.performance.memory?.total;
  }

  // Add remaining metadata
  if (entry.metadata) {
    dbEntry.metadata = { ...dbEntry.metadata, ...entry.metadata };
  }

  return dbEntry;
}

/**
 * Write log entries to database
 */
export async function writeLogsToDatabase(entries: LogEntry[]): Promise<void> {
  if (entries.length === 0) return;

  if (isClickHouseEnabled()) {
    // Same field extraction as the PG path, then (row) → void into the buffer.
    for (const entry of entries) {
      insertSystemLog(convertToDbFormat(entry));
    }
    return;
  }

  try {
    const dbEntries = entries.map(convertToDbFormat);
    
    // Batch insert
    await db.insert(systemLogs).values(dbEntries);
  } catch (error) {
    // Fallback to console if database write fails
    console.error('[Logger] Failed to write logs to database:', error);
    console.error('[Logger] Failed entries:', entries.length);
  }
}

/**
 * Write API metrics to database
 */
export async function writeApiMetrics(given: {
  endpoint: string;
  method: string;
  statusCode: number;
  duration: number;
  requestSize?: number;
  responseSize?: number;
  userId?: string;
  sessionId?: string;
  ip?: string;
  userAgent?: string;
  error?: string;
  requestId?: string;
  cacheHit?: boolean;
  cacheKey?: string;
  timestamp?: Date;
}): Promise<void> {
  const metrics = { ...given, ...trimReport({ endpoint: given.endpoint, ...(given.error && { error: given.error }) }) };
  if (isClickHouseEnabled()) {
    insertApiMetric(metrics);
    return;
  }

  try {
    await db.insert(apiMetrics).values({
      id: createId(),
      timestamp: metrics.timestamp ?? new Date(),
      endpoint: metrics.endpoint,
      method: metrics.method as HttpMethod,
      statusCode: metrics.statusCode,
      duration: metrics.duration,
      requestSize: metrics.requestSize,
      responseSize: metrics.responseSize,
      userId: metrics.userId,
      sessionId: metrics.sessionId,
      ip: metrics.ip,
      userAgent: metrics.userAgent,
      error: metrics.error,
      requestId: metrics.requestId,
      cacheHit: metrics.cacheHit,
      cacheKey: metrics.cacheKey,
    });
  } catch (error) {
    console.error('[Logger] Failed to write API metrics:', error);
  }
}

/**
 * Write AI usage to database
 */
export async function writeAiUsage(usage: {
  userId: string;
  provider: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cost?: number;
  duration?: number;
  conversationId?: string;
  messageId?: string;
  pageId?: string;
  driveId?: string;
  /** The `agent_workspaces.id` this usage attributes to — terminal runtime/storage charges only. */
  sessionId?: string;
  /** WAL-5: the wallet this usage is charged to, when the caller named one (recorded with the row). */
  walletId?: string;
  /** SPEND-10: the automation (its stored reference, automation-attribution) the call ran for with no person present. */
  automationRef?: string;
  /** BYOK (ADR 0009): whose provider key ran the call; default 'managed'. */
  keySource?: 'managed' | 'user_key';
  success?: boolean;
  error?: string;
  source?: string;
  metadata?: LogInput;

  // Context tracking
  contextMessages?: string[];
  contextSize?: number;
  systemPromptTokens?: number;
  toolDefinitionTokens?: number;
  conversationTokens?: number;
  messageCount?: number;
  wasTruncated?: boolean;
  truncationStrategy?: string;

  // 'pending' marks an OpenRouter row for the async cost-reconcile cron (it reads the
  // generation ids from metadata). Omitted/undefined leaves the column NULL (never
  // reconciled — direct providers, or OpenRouter rows that carried no generation id).
  reconcileStatus?: 'pending';
}): Promise<string | null> {
  const id = createId();
  try {
    await db.insert(aiUsageLogs).values({
      id,
      timestamp: new Date(),
      userId: usage.userId,
      provider: usage.provider,
      model: usage.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      cost: usage.cost,
      duration: usage.duration,
      conversationId: usage.conversationId,
      messageId: usage.messageId,
      pageId: usage.pageId,
      driveId: usage.driveId,
      sessionId: usage.sessionId,
      walletId: usage.walletId,
      automationRef: usage.automationRef,
      keySource: usage.keySource ?? 'managed',
      success: usage.success,
      error: usage.error,
      source: usage.source,
      metadata: usage.metadata,

      // Context tracking
      contextMessages: usage.contextMessages,
      contextSize: usage.contextSize,
      systemPromptTokens: usage.systemPromptTokens,
      toolDefinitionTokens: usage.toolDefinitionTokens,
      conversationTokens: usage.conversationTokens,
      messageCount: usage.messageCount,
      wasTruncated: usage.wasTruncated,
      truncationStrategy: usage.truncationStrategy,

      // Async cost-reconcile marker (OpenRouter rows with generation ids only).
      reconcileStatus: usage.reconcileStatus,

      // On-prem: set retention expiry for HIPAA compliance (default 90 days)
      ...(isOnPrem() ? {
        expiresAt: (() => {
          const days = parseInt(process.env.AI_LOG_RETENTION_DAYS || '90', 10);
          return new Date(Date.now() + ((Number.isNaN(days) ? 90 : days) * 24 * 60 * 60 * 1000));
        })(),
      } : {}),
    });
    return id;
  } catch (error) {
    console.error('[Logger] Failed to write AI usage:', error);
    return null;
  }
}

/**
 * Write user activity to database
 */
export async function writeUserActivity(given: {
  userId: string;
  action: string;
  resource?: string;
  resourceId?: string;
  driveId?: string;
  pageId?: string;
  sessionId?: string;
  ip?: string;
  userAgent?: string;
  metadata?: LogInput;
}): Promise<void> {
  const activity = { ...given, ...trimReport({ ...(given.metadata && { metadata: given.metadata }) }) };
  if (isClickHouseEnabled()) {
    insertUserActivity(activity);
    return;
  }

  try {
    await db.insert(userActivities).values({
      id: createId(),
      timestamp: new Date(),
      userId: activity.userId,
      action: activity.action,
      resource: activity.resource,
      resourceId: activity.resourceId,
      driveId: activity.driveId,
      pageId: activity.pageId,
      sessionId: activity.sessionId,
      ip: activity.ip,
      userAgent: activity.userAgent,
      metadata: activity.metadata,
    });
  } catch (error) {
    console.error('[Logger] Failed to write user activity:', error);
  }
}

/**
 * Write error to database
 */
export async function writeError(given: {
  name: string;
  message: string;
  stack?: string;
  userId?: string;
  sessionId?: string;
  requestId?: string;
  endpoint?: string;
  method?: string;
  file?: string;
  line?: number;
  column?: number;
  ip?: string;
  userAgent?: string;
  metadata?: LogInput;
}): Promise<void> {
  const error = {
    ...given,
    ...trimReport({
      message: given.message,
      ...(given.stack && { stack: given.stack }),
      ...(given.endpoint && { endpoint: given.endpoint }),
      ...(given.metadata && { metadata: given.metadata }),
    }),
  };
  if (isClickHouseEnabled()) {
    insertError(error);
    return;
  }

  try {
    await db.insert(errorLogs).values({
      id: createId(),
      timestamp: new Date(),
      name: error.name,
      message: error.message,
      stack: error.stack,
      userId: error.userId,
      sessionId: error.sessionId,
      requestId: error.requestId,
      endpoint: error.endpoint,
      method: error.method as HttpMethod,
      file: error.file,
      line: error.line,
      column: error.column,
      ip: error.ip,
      userAgent: error.userAgent,
      metadata: error.metadata,
    });
  } catch (err) {
    console.error('[Logger] Failed to write error log:', err);
  }
}