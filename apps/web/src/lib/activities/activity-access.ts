/**
 * Which activity rows a request may read, and which of their columns.
 *
 * activityAccess is the one row rule behind the feed, its export and actor list, the page and drive history
 * and the single-activity route. It is SQL, so counts and paging stay exact:
 *   - a row about a page needs view access to that page. A page in the trash is asked one by one, because the bulk
 *     lookup answers no for every trashed page and the feed is where a trashed page is restored from;
 *   - a row whose page has been deleted for good stays with the drive's admins and the person who made the change;
 *   - a row about an AI chat message or conversation also needs access to that conversation, by the rule of
 *     canAccessConversation: its owner, or anyone who can view its page once it is shared, until it is deleted; then
 *     only its owner. On a built-in Imago page it also needs a credential for the whole account (imago-chat-access.ts);
 *   - and the credential must pass the sign-in policy (activitySignInCondition).
 *
 * The caller still decides the scope itself (drive membership, page access, own rows).
 */
import { db } from '@pagespace/db/db';
import { and, eq, exists, inArray, isNotNull, isNull, notInArray, or, sql, type SQL } from '@pagespace/db/operators';
import { channelMessages } from '@pagespace/db/schema/chat';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import {
  canPrincipalViewPage,
  getPrincipalBatchPagePermissions,
  isPrincipalDriveOwnerOrAdmin,
  type AuthResult,
} from '@/lib/auth';
import { isLimitedToDrives } from '@/lib/auth/account-level-read';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { notOnImagoPage } from '@/lib/ai/core/imago-chat-access';
import { derivedPageId } from '@/lib/repositories/unified-message-scope';
import { activitySignInCondition } from './activity-sign-in-filter';

/** Resources that live on a page. */
const PAGE_RESOURCES = ['page', 'agent', 'permission', 'file'] as const;
const CHAT_RESOURCES = ['message', 'conversation'] as const;
const TRASH_CHECK_BATCH = 20;

async function viewablePageIds(auth: AuthResult, pageIds: string[]): Promise<string[]> {
  if (pageIds.length === 0) return [];
  const permissions = await getPrincipalBatchPagePermissions(auth, pageIds);
  const viewable = pageIds.filter((id) => permissions.get(id)?.canView);
  const refused = pageIds.filter((id) => !permissions.get(id)?.canView);
  if (refused.length === 0) return viewable;

  const trashed = await db.select({ id: pages.id }).from(pages).where(and(inArray(pages.id, refused), eq(pages.isTrashed, true)));
  for (let i = 0; i < trashed.length; i += TRASH_CHECK_BATCH) {
    const batch = trashed.slice(i, i + TRASH_CHECK_BATCH);
    const answers = await Promise.all(batch.map(({ id }) => canPrincipalViewPage(auth, id)));
    viewable.push(...batch.filter((_, index) => answers[index]).map(({ id }) => id));
  }
  return viewable;
}

/**
 * The rows of `scope` that pass `rule`, by id. The rule looks other tables up per row, so it is asked in a query of its
 * own: a relational query (db.query) renames activity_logs, and such a lookup would no longer find it.
 */
const rowsPassing = (scope: SQL | undefined, rule: SQL | undefined): SQL =>
  inArray(activityLogs.id, db.select({ id: activityLogs.id }).from(activityLogs).where(and(scope, rule)));

/**
 * Rows about AI chats, by the rule of canAccessConversation: the conversation's owner, or anyone who can view its page
 * once it is shared, until it is deleted: its owner alone keeps those rows. View access to the row's own page is the
 * caller's to check, so a shared conversation only has to live on that page. Channel messages belong to their page and
 * need nothing more. A message or conversation that no longer exists has no owner to ask, so its rows are left out.
 */
function chatRule(userId: string, driveLimited: boolean, ownConversationId: string | null = null): SQL | undefined {
  const mayAccessConversation = and(
    or(
      eq(conversations.userId, userId),
      and(eq(conversations.isShared, true), eq(conversations.isActive, true), eq(conversations.type, 'page'), eq(conversations.contextId, activityLogs.pageId)),
    ),
    driveLimited
      ? or(notOnImagoPage(derivedPageId()), ownConversationId ? eq(conversations.id, ownConversationId) : undefined)
      : undefined,
  );
  const inChannel = and(
    isNotNull(activityLogs.pageId),
    or(
      sql`${activityLogs.metadata}->>'conversationType' = 'channel'`,
      exists(db.select({ one: sql`1` }).from(channelMessages)
        .where(and(eq(channelMessages.id, activityLogs.resourceId), eq(channelMessages.pageId, activityLogs.pageId)))),
    ),
  );
  return or(
    notInArray(activityLogs.resourceType, [...CHAT_RESOURCES]),
    and(eq(activityLogs.resourceType, 'message'), or(
      inChannel,
      exists(db.select({ one: sql`1` }).from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .where(and(eq(messages.id, activityLogs.resourceId), mayAccessConversation))),
    )),
    and(eq(activityLogs.resourceType, 'conversation'),
      exists(db.select({ one: sql`1` }).from(conversations)
        .where(and(eq(conversations.id, activityLogs.resourceId), mayAccessConversation)))),
  );
}

/**
 * The condition that leaves out, of the rows `scope` selects, those about an AI chat this person may not open.
 * `ownConversationId` is the chat a scheduled or triggered run works in, which stays open to that run.
 */
export const chatActivityCondition = (
  userId: string,
  driveLimited: boolean,
  scope: SQL | undefined,
  ownConversationId: string | null = null,
): SQL => rowsPassing(scope, chatRule(userId, driveLimited, ownConversationId));

/**
 * Rows whose page has been deleted for good: with the page link gone, only the person who made the change and the admins
 * of the drive still see them. `administers` answers for whoever is reading, among the drives in `driveIds`.
 */
export async function purgedPageCondition(
  userId: string,
  driveIds: string[],
  administers: (driveId: string) => Promise<boolean>,
): Promise<SQL | undefined> {
  const answers = await Promise.all(driveIds.map(administers));
  const administered = driveIds.filter((_, index) => answers[index]);
  return or(
    isNotNull(activityLogs.pageId),
    notInArray(activityLogs.resourceType, [...PAGE_RESOURCES]),
    eq(activityLogs.userId, userId),
    administered.length > 0 ? inArray(activityLogs.driveId, administered) : undefined,
  );
}

export interface ActivityAccess {
  /** The condition for a plain select from activity_logs. */
  rows: SQL | undefined;
  /** The same rows for a relational query (db.query.activityLogs), see rowsPassing. */
  rowsById: SQL;
}

/** Which of the rows `scope` selects this request may read. The caller still applies `scope` itself. */
export async function activityAccess(auth: AuthResult, scope: SQL | undefined): Promise<ActivityAccess> {
  const sources = await db
    .selectDistinct({ driveId: activityLogs.driveId, pageId: activityLogs.pageId })
    .from(activityLogs)
    .where(scope);
  const pageIds = [...new Set(sources.flatMap((source) => (source.pageId ? [source.pageId] : [])))];
  const pagelessDriveIds = [...new Set(sources.flatMap((source) => (source.driveId && !source.pageId ? [source.driveId] : [])))];

  const [viewable, pageStillKnown, signIn] = await Promise.all([
    viewablePageIds(auth, pageIds),
    purgedPageCondition(auth.userId, pagelessDriveIds, (id) => isPrincipalDriveOwnerOrAdmin(auth, id)),
    activitySignInCondition(actorFromAuth(auth), sources),
  ]);
  const onViewablePage = or(isNull(activityLogs.pageId), sql`${activityLogs.pageId} = ANY(${sql.param(viewable)}::text[])`);

  const rows = and(onViewablePage, pageStillKnown, chatRule(auth.userId, isLimitedToDrives(auth)), signIn);
  return { rows, rowsById: rowsPassing(scope, rows) };
}

interface RowWithValues {
  resourceType: string;
  resourceId: string;
  previousValues?: Record<string, unknown> | null;
  newValues?: Record<string, unknown> | null;
}

/**
 * The same rows, where a row about a channel message that has been deleted no longer carries the message's text. AI chat
 * messages are left as they are: chatRule already keeps them to the people who may open the conversation.
 */
export async function withoutDeletedChannelText<T extends RowWithValues>(rows: T[]): Promise<T[]> {
  const ids = [...new Set(rows.filter((row) => row.resourceType === 'message' && (row.previousValues || row.newValues)).map((row) => row.resourceId))];
  if (ids.length === 0) return rows;
  const [inChats, inChannels] = await Promise.all([
    db.select({ id: messages.id }).from(messages).where(inArray(messages.id, ids)),
    db.select({ id: channelMessages.id }).from(channelMessages).where(and(inArray(channelMessages.id, ids), eq(channelMessages.isActive, true))),
  ]);
  const present = new Set([...inChats, ...inChannels].map(({ id }) => id));
  return rows.map((row) => (row.resourceType === 'message' && !present.has(row.resourceId) ? { ...row, previousValues: null, newValues: null } : row));
}

/** The columns the feed shows. Snapshots, content references, hashes and stored metadata are never read for it. */
export const ACTIVITY_FEED_COLUMNS = {
  id: true,
  timestamp: true,
  userId: true,
  actorEmail: true,
  actorDisplayName: true,
  isAiGenerated: true,
  aiProvider: true,
  aiModel: true,
  aiConversationId: true,
  operation: true,
  resourceType: true,
  resourceId: true,
  resourceTitle: true,
  driveId: true,
  pageId: true,
  rollbackFromActivityId: true,
  rollbackSourceOperation: true,
  rollbackSourceTimestamp: true,
  rollbackSourceTitle: true,
  updatedFields: true,
  previousValues: true,
  newValues: true,
  changeGroupId: true,
  changeGroupType: true,
  isArchived: true,
  chainSeq: true,
} as const;

/** The published SDK requires a key for every activity column, so the ones the feed does not read are null. */
const UNREAD_COLUMNS = {
  contentSnapshot: null,
  contentFormat: null,
  contentRef: null,
  contentSize: null,
  metadata: null,
  streamId: null,
  streamSeq: null,
  stateHashBefore: null,
  stateHashAfter: null,
  dataCategory: null,
  legalBasis: null,
  retentionPolicy: null,
  recipients: null,
  previousLogHash: null,
  logHash: null,
  chainSeed: null,
} as const;

export const toFeedEntry = <T extends object>(row: T): T & typeof UNREAD_COLUMNS => ({ ...row, ...UNREAD_COLUMNS });
