#!/usr/bin/env bun
/**
 * Tenant data export script.
 *
 * Exports a team's data from the shared PageSpace SaaS database
 * into a portable bundle (data.sql + files/ + manifest.json).
 *
 * Usage:
 *   tsx scripts/tenant-export.ts \
 *     --users user1,user2 \
 *     --output ./export-bundle/ \
 *     [--database-url postgres://...] \
 *     [--file-storage-path /data/files] \
 *     [--dry-run]
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { sql } from 'drizzle-orm';
import { mkdir, writeFile, copyFile } from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import { resolvePathWithin } from '@pagespace/lib/security/path-validator';
import { TABLE_IMPORT_ORDER } from './lib/migration-types';
import type {
  ExportOptions,
  ExportManifest,
  ExportTableName,
  ManifestTableCounts,
  DbClient,
} from './lib/migration-types';
import {
  buildInsert,
  buildConversationMovesInsert,
  buildDeferredUpdate,
  computeFileChecksum,
  writeManifest,
  toSqlInList,
  validateIds,
  conversationSelectionWhere,
  contentTagSelectionWhere,
  workspaceSelectionWhere,
} from './lib/migration-utils';
import {
  exportColumns as cols,
  deferredColumns,
} from './lib/tenant-export-columns';
import {
  orgSelectionWhere,
  migratingOrgIds,
  walletCandidateWhere,
  keptWalletIds,
  orgWalletSelectionWhere,
  type OrgWalletScope,
  type ScopedOrgWalletTable,
  type WalletRef,
} from './lib/org-wallet-selection';
import {
  existingHomeCheck,
  favoriteSelectionWhere,
  homeImagoPagesQuery,
  imagoDriveAccessSelectionWhere,
  imagoPointerSelectionWhere,
  pageSelectionWhere,
} from './lib/imago-page-selection';

// ─── Column definitions per table ──────────────────────────────
// The per-table column lists live in ./lib/tenant-export-columns.ts, and are
// checked against the live Drizzle schema by the drift guard in
// scripts/__tests__/tenant-export-columns.test.ts. Add a column to the schema
// without deciding there — carried or explicitly excluded — and that test goes
// red. Do NOT re-introduce hand-maintained lists in this file.

// ─── Query helpers ──────────────────────────────

async function queryRows(db: DbClient, query: ReturnType<typeof sql>): Promise<Record<string, unknown>[]> {
  const result = await db.execute(query);
  return result.rows as Record<string, unknown>[];
}

// ─── Export logic ──────────────────────────────

/**
 * Discover all drive IDs where any of the specified users is a member.
 */
export async function discoverDrives(
  db: DbClient,
  userIds: string[],
): Promise<string[]> {
  if (userIds.length === 0) return [];
  const rows = await queryRows(
    db,
    sql.raw(`SELECT DISTINCT "driveId" FROM drive_members WHERE "userId" IN (${toSqlInList(userIds)})`),
  );
  return rows.map((r) => r.driveId as string);
}

/**
 * Null out nullable FK references that point outside the export set.
 * A ref that survives into the bundle but names a row the bundle does not
 * carry aborts the whole import on its FK, so every carried FK column has to
 * be either filtered, nulled here, or provably in-set.
 */
function nullifyOrphanedRefs(
  rows: Record<string, unknown>[],
  idSet: Set<string>,
  ...columns: string[]
): void {
  for (const row of rows) {
    for (const col of columns) {
      if (row[col] && !idSet.has(row[col] as string)) {
        row[col] = null;
      }
    }
  }
}

/** Null out FK references to users not in the export set. */
const nullifyOrphanedUserRefs = nullifyOrphanedRefs;

/** Null out FK references to pages not in the export set. */
const nullifyOrphanedPageRefs = nullifyOrphanedRefs;

/** The id sets a node's `targetId` can be checked against, by `targetKind`. */
interface NodeTargetSets {
  chat: Set<string>;
  terminal: Set<string>;
  page: Set<string>;
}

/**
 * UNBIND every workspace node whose target does not travel — the polymorphic
 * analogue of `nullifyOrphanedRefs`, which cannot do this job because there is
 * no FK to follow: `agent_workspace_nodes.targetId` names a conversation, a
 * shell or a page ACCORDING TO `targetKind`, and the column itself references
 * nothing.
 *
 * UNBIND, NOT PRUNE, and that is the whole decision here. Dropping the row
 * would be the intuitive move and it is the wrong one twice over. A pane's
 * parent split exists to divide space between at least two children —
 * `validateTree` calls a split with fewer `degenerate_split` — so removing one
 * pane leaves a tree the tenant REFUSES to read (`nodesFromRows` rejects the
 * whole set, not the bad row), turning "one thread did not come" into "this
 * workspace does not open". Repairing that properly means collapsing the split
 * and reseating fractions, i.e. re-implementing the node algebra inside a SQL
 * exporter. Nulling the pair instead preserves the tree exactly and lands on a
 * state the model already spells: an unbound pane rendering the target picker,
 * which is what a user sees when they split a pane and have not chosen its
 * contents yet.
 *
 * BOTH COLUMNS OR NEITHER. The row parse refuses a half-bound pane outright
 * (`a pane target needs both a kind and an id, or neither`) and rejects the
 * whole workspace with it, so clearing one column and leaving the other would
 * export precisely the unreadable state the paragraph above is avoiding. A row
 * that arrives here ALREADY half-bound — the database has no CHECK against it —
 * is cleared for the same reason rather than carried forward.
 */
function unbindOutOfBundleTargets(
  nodes: Record<string, unknown>[],
  sets: NodeTargetSets,
): void {
  for (const node of nodes) {
    const kind = node.targetKind as string | null;
    const targetId = node.targetId as string | null;
    if (kind === null && targetId === null) continue;

    const inBundle =
      kind !== null && targetId !== null &&
      (kind === 'chat' ? sets.chat.has(targetId)
        : kind === 'terminal' ? sets.terminal.has(targetId)
        : kind === 'page' ? sets.page.has(targetId)
        : false);

    if (!inBundle) {
      node.targetKind = null;
      node.targetId = null;
    }
  }
}

/**
 * Agent users cannot travel (ADR 0008; D-32). An agent's only credential is its
 * `agent_identities` row, and agent credentials do not cross deployments — so a
 * migrated agent could never sign in again, and it has no inbox to recover
 * through. Skipping it instead would silently drop the drives and pages it owns,
 * so the export refuses, before writing anything, and names the agents.
 */
class AgentUsersNotExportableError extends Error {
  override name = 'AgentUsersNotExportableError';

  constructor(agentUserIds: readonly string[]) {
    super(
      `Tenant export refused: the scope contains agent users (${agentUserIds.join(', ')}). ` +
      'Agent credentials do not cross deployments, and skipping them would drop the content they own — D-32.',
    );
  }
}

/**
 * Tables whose INSERT forgives ONLY a primary-key conflict (`buildInsert`'s
 * `conflictTarget`): a re-imported bundle is still a no-op, and a collision on
 * any OTHER unique index raises and aborts the bundle instead of dropping the
 * row in silence.
 *
 *  - `agent_workspace_nodes`: its chat index is GLOBAL — a conversation is bound
 *    to at most one node anywhere — so a destination that already holds one of
 *    these threads would otherwise skip the node and lose the thread's place in
 *    its workspace (see `buildInsert`'s docblock for the measured behaviour).
 *  - `organizations`: a slug already taken in the destination would otherwise
 *    skip the org, and every org drive would then fail on its FK with a message
 *    that names the drive rather than the slug.
 *  - `user_builtin_agents`: a destination that already has an Imago pointer for
 *    the person would otherwise keep it, and leave the carried page and its
 *    chats on a page nothing names.
 *  - every org and wallet table: a secondary unique key already taken in the
 *    destination (an org slug, a root wallet, a funding leg's `sourceRef`, a
 *    Stripe subscription id, a verified domain, an invitation token hash, a
 *    membership) would otherwise skip the row in silence — an org whose drives
 *    then fail on their FK, a balance replaced by the destination's, a funding
 *    leg gone so the wallet's top-up no longer equals its legs (D-OW-13).
 */
export const CONFLICT_TARGETS: Partial<Record<ExportTableName, readonly string[]>> = {
  agent_workspace_nodes: ['rootId', 'id'],
  organizations: ['id'],
  user_builtin_agents: ['id'],
  org_members: ['id'],
  org_invitations: ['id'],
  org_subscriptions: ['id'],
  org_subscription_funding: ['id'],
  org_domains: ['id'],
  org_member_departures: ['id'],
  org_departure_suppressions: ['id'],
  org_guest_holds: ['id'],
  drive_join_requests: ['id'],
  wallets: ['id'],
  wallet_funding_legs: ['id'],
  wallet_consumer_caps: ['walletId', 'consumerKey'],
  wallet_debt_notices: ['walletId'],
  wallet_cap_alerts: ['walletId', 'consumerKey', 'capWindow', 'periodStart', 'threshold'],
  drive_spend_overrides: ['userId', 'driveId'],
  automation_skip_notices: ['driveId'],
};

/** `org_member_departures` → `orgMemberDepartures`, the manifest's key for a table. */
function manifestKey(table: ExportTableName): string {
  return table.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

export interface ExportResult {
  manifest: ExportManifest;
  sqlStatements: string;
  /**
   * Workspaces holding an exported thread whose drive is not in the bundle, so
   * neither is their pane layout or terminal scrollback. Mostly
   * global-assistant sessions, which live in a Home drive.
   */
  workspacesLeftBehind: number;
}

/**
 * Run the full export pipeline.
 * Returns the manifest and SQL content (useful for testing).
 */
export async function runExport(options: ExportOptions): Promise<ExportResult> {
  const pool = new Pool({ connectionString: options.databaseUrl });
  const db = drizzle(pool);

  try {
    return await exportData(db, options);
  } finally {
    await pool.end();
  }
}

export async function exportData(
  db: DbClient,
  options: ExportOptions,
): Promise<ExportResult> {
  const { userIds, outputDir, fileStoragePath, dryRun } = options;
  const userIdSet = new Set(userIds);

  // 1. Discover drives
  const driveIds = await discoverDrives(db, userIds);
  if (driveIds.length === 0) {
    throw new Error('No drives found for the specified users');
  }

  const driveIn = toSqlInList(driveIds);
  const userIn = toSqlInList(userIds);

  // The requested users' Imago pages that hold chats of theirs, and the Home drives those are in
  // (./lib/imago-page-selection.ts). `driveIn` and `pageIn` stay the member drives and their pages: only the
  // Imago page itself comes out of a Home drive.
  const homeImagoPages = await queryRows(db, sql.raw(homeImagoPagesQuery(userIn)));
  const carriedDriveIds = [...new Set([...driveIds, ...homeImagoPages.map((p) => p.driveId as string)])];
  const carriedDriveIn = toSqlInList(carriedDriveIds);

  // 2. Query all data
  const usersData = await queryRows(db, sql.raw(
    `SELECT * FROM users WHERE id IN (${userIn})`,
  ));

  const userProfilesData = await queryRows(db, sql.raw(
    `SELECT * FROM user_profiles WHERE "userId" IN (${userIn})`,
  ));

  const drivesData = await queryRows(db, sql.raw(
    `SELECT * FROM drives WHERE id IN (${carriedDriveIn})`,
  ));
  const homeDrivesData = drivesData.filter((drive) => drive.kind === 'HOME');
  // Homes share one family of names, and the tenant may have given this one already.
  for (const home of homeDrivesData) home.publishSubdomain = null;

  const imagoDriveAccessData = await queryRows(db, sql.raw(
    `SELECT * FROM imago_drive_access WHERE ${imagoDriveAccessSelectionWhere(userIn, carriedDriveIn)}`,
  ));

  // The orgs the bundle carries (Spec X-3): every org a carried drive names —
  // `drives.orgId` is a RESTRICT FK, so the drive cannot land without it — and
  // every org a requested user belongs to. See ./lib/org-wallet-selection.ts.
  const organizationsData = await queryRows(db, sql.raw(
    `SELECT * FROM organizations WHERE ${orgSelectionWhere(driveIn, userIn)} ORDER BY id`,
  ));

  const driveRolesData = await queryRows(db, sql.raw(
    `SELECT * FROM drive_roles WHERE "driveId" IN (${driveIn})`,
  ));

  const driveMembersData = await queryRows(db, sql.raw(
    `SELECT * FROM drive_members WHERE "driveId" IN (${driveIn}) AND "userId" IN (${userIn})`,
  ));
  nullifyOrphanedUserRefs(driveMembersData, userIdSet, 'invitedBy');

  const pagesData = await queryRows(db, sql.raw(
    `SELECT * FROM pages WHERE ${pageSelectionWhere(driveIn, toSqlInList(homeImagoPages.map((p) => p.id as string)))}`,
  ));
  const pageIdSet = new Set(pagesData.map((r) => r.id as string));
  const memberDriveIdSet = new Set(driveIds);
  const pageIn = toSqlInList(pagesData.filter((p) => memberDriveIdSet.has(p.driveId as string)).map((p) => p.id as string));

  const builtinAgentsData = await queryRows(db, sql.raw(
    `SELECT * FROM user_builtin_agents WHERE ${imagoPointerSelectionWhere(userIn, toSqlInList(pageIdSet))}`,
  ));

  // Null out parentId / originalParentId if they point outside exported pages
  nullifyOrphanedPageRefs(pagesData, pageIdSet, 'parentId', 'originalParentId');

  // `drives.homePageId` / `drives.not_found_page_id` point FORWARD at pages,
  // which is why they ride a trailing UPDATE rather than the drives INSERT
  // (see `deferredColumns` in ./lib/tenant-export-columns.ts). Same orphan
  // rule as any other page ref.
  nullifyOrphanedPageRefs(drivesData, pageIdSet, 'homePageId', 'not_found_page_id');

  const channelMessagesData = await queryRows(db, sql.raw(
    `SELECT * FROM channel_messages WHERE "pageId" IN (${pageIn})`,
  ));

  /**
   * Conversations: the ones the requested users own, PLUS every conversation
   * ATTACHED TO AN EXPORTED PAGE.
   *
   * The second half is not optional. The two sets are gathered along different
   * axes — conversations by OWNER, pages by DRIVE — so a page chat started by
   * a drive member outside `userIds` would otherwise be exported as messages
   * with no parent row, and `messages.conversationId` is NOT NULL and FK'd, so
   * the import of that bundle aborts. Their owners are pulled into the user
   * set below, since `conversations.userId` is NOT NULL and FK'd too.
   *
   * The page predicate is `unifiedPageScope`'s pair, in SQL: a `type='page'`
   * thread names its page in `contextId`, a `type='client'` API thread in
   * `agentPageId`. It used to be derived from `chat_messages.pageId` — asking
   * the conversation directly is both narrower and correct now that a
   * message's page IS its conversation's page.
   *
   * The rule lives in `conversationSelectionSql` (shared with `tenant-validate`)
   * so the validator cannot drift into asking a narrower question than the
   * export answered and then print PASS for rows it never compared.
   */
  const conversationsData = await queryRows(db, sql.raw(
    `SELECT * FROM conversations WHERE ${conversationSelectionWhere(userIn, pageIn)}`,
  ));
  const conversationIds = conversationsData.map((r) => r.id as string);
  // Its owner is the conversation's, who is in the bundle.
  const conversationMovesData = await queryRows(db, sql.raw(
    `SELECT * FROM conversation_moves WHERE "conversationId" IN (${toSqlInList(conversationIds)})`,
  ));

  // For channel messages from non-exported users, we need to include those user records
  const referencedUserIds = new Set(userIds);
  for (const msg of channelMessagesData) {
    if (msg.userId) referencedUserIds.add(msg.userId as string);
  }
  // …and the owners of the conversations pulled in above (NOT NULL + FK'd)
  for (const conversation of conversationsData) {
    if (conversation.userId) referencedUserIds.add(conversation.userId as string);
  }
  // …and every carried drive's lead and org's Owner (`drives.ownerId`,
  // `organizations.ownerId`: both NOT NULL + FK'd). An Open org drive reaches
  // the bundle through a member's materialized row while its lead may not be
  // migrating; without the lead's row the drive's INSERT aborts the import.
  for (const row of [...drivesData, ...organizationsData]) {
    referencedUserIds.add(row.ownerId as string);
  }

  // Fetch any additional referenced users not in original set
  const additionalUserIds = [...referencedUserIds].filter((id) => !userIdSet.has(id));
  if (additionalUserIds.length > 0) {
    const additionalUsers = await queryRows(db, sql.raw(
      `SELECT * FROM users WHERE id IN (${toSqlInList(additionalUserIds)})`,
    ));
    usersData.push(...additionalUsers);
  }

  const agentUserIds = usersData.filter((u) => u.accountType === 'agent').map((u) => u.id as string);
  if (agentUserIds.length > 0) {
    throw new AgentUsersNotExportableError(agentUserIds);
  }

  // Strip suspension flags — these may be set as a migration read-only lock
  // on the shared instance and must not leak into the tenant
  for (const user of usersData) {
    user.suspendedAt = null;
    user.suspendedReason = null;
  }

  // Build the authoritative set of all users in the export (initial + discovered)
  const allExportedUserIdSet = new Set(usersData.map((u) => u.id as string));
  const allUserIn = toSqlInList(allExportedUserIdSet);

  // `pages.createdBy` (ON DELETE SET NULL) — the author may be a drive member
  // who is not part of this migration.
  nullifyOrphanedUserRefs(pagesData, allExportedUserIdSet, 'createdBy');

  const channelMessageIds = channelMessagesData.map((r) => r.id as string);
  const channelMessageIdSet = new Set(channelMessageIds);
  /**
   * The three channel-message self-references. `parentId` and `mirroredFromId`
   * stay inside one channel by construction, but a QUOTE can name a message in
   * a channel this migration does not carry, so all three are checked. Refs
   * that DO resolve need no ordering care: Postgres queues RI checks as
   * AFTER-ROW triggers fired once the statement finishes, so a self-reference
   * inside a single multi-row INSERT resolves regardless of row order.
   */
  nullifyOrphanedRefs(
    channelMessagesData,
    channelMessageIdSet,
    'parentId',
    'mirroredFromId',
    'quotedMessageId',
  );
  // Filter reactions to only include those from exported users (userId is NOT NULL)
  const channelReactionsDataRaw = channelMessageIds.length > 0
    ? await queryRows(db, sql.raw(
        `SELECT * FROM channel_message_reactions WHERE "messageId" IN (${toSqlInList(channelMessageIds)})`,
      ))
    : [];
  const channelReactionsData = channelReactionsDataRaw.filter(
    (r) => allExportedUserIdSet.has(r.userId as string),
  );

  const channelReadStatusData = await queryRows(db, sql.raw(
    `SELECT * FROM channel_read_status WHERE "userId" IN (${userIn}) AND "channelId" IN (${pageIn})`,
  ));

  /**
   * Agent sessions — the working contexts that HOLD the exported conversations.
   *
   * "Hold" is a chat-bound `agent_workspace_nodes` row, not a column: this used
   * to map `conversations.workspaceId` off the rows already in hand, and that
   * column is dropped. It is a query now rather than a projection, which is the
   * only real difference — the set it produces is the same one.
   *
   * Carried because a session owns a thread's filesystem, which is otherwise
   * unrecoverable. Which sessions travel is `workspaceSelectionWhere`'s rule,
   * shared with the validator: in an exported drive, owned by an exported user,
   * holding an exported conversation. The Sprite-identity columns do NOT
   * travel; see the exclusion allowlist in ./lib/tenant-export-columns.ts.
   *
   * The nodes THEMSELVES are carried too, below — membership travels rather
   * than being rebuilt by the tenant. See ./lib/tenant-export-columns.ts for
   * why, and `unbindOutOfBundleTargets` above for the one thing that makes
   * carrying them more than a query.
   */
  const agentSessionsData = await queryRows(db, sql.raw(
    `SELECT * FROM agent_workspaces WHERE ${workspaceSelectionWhere(allUserIn, driveIn, toSqlInList(conversationIds))}`,
  ));

  const [leftBehind] = await queryRows(db, sql.raw(
    `SELECT count(*)::int AS count FROM agent_workspaces`
    + ` WHERE "ownerId" IN (${allUserIn}) AND "driveId" NOT IN (${driveIn})`
    + ` AND id IN (SELECT "rootId" FROM agent_workspace_nodes`
    + ` WHERE "targetKind" = 'chat' AND "targetId" IN (${toSqlInList(conversationIds)}))`,
  ));

  // Threads whose session did not make the cut travel as plain history. There
  // is nothing to null on them any more: membership was a node, the nodes are
  // not carried, and a conversation row says nothing about a workspace.
  const exportedSessionIdSet = new Set(agentSessionsData.map((s) => s.id as string));

  /**
   * The sessions' TERMINALS. Scoped to the sessions that survived the owner
   * filter above, then filtered again on `ownerId`: both of this table's FKs
   * are NOT NULL with `ON DELETE CASCADE`, so unlike a conversation there is
   * no "orphan it and carry it anyway" shape — a shell whose owner is outside
   * the migration simply does not travel. In practice the second filter is a
   * no-op (a session's shells are its owner's), and it is here so that stops
   * being an assumption the export relies on silently.
   */
  const shellsDataRaw = exportedSessionIdSet.size > 0
    ? await queryRows(db, sql.raw(
        `SELECT * FROM agent_workspace_shells WHERE "workspaceId" IN (${toSqlInList(exportedSessionIdSet)})`,
      ))
    : [];
  const agentShellsData = shellsDataRaw.filter(
    (s) => allExportedUserIdSet.has(s.ownerId as string),
  );

  /**
   * THE SESSIONS' TREES — and therefore their MEMBERSHIP. A thread is in a
   * workspace exactly when a chat-bound node of that workspace names it, so
   * this is the table that used to be `conversations.workspaceId`; without it
   * the tenant opens every session empty and every thread is reachable only
   * through past-conversation history.
   *
   * SCOPED BY `rootId`, WHICH IS WHAT KEEPS A TREE WHOLE. The composite self-FK
   * `(rootId, parentId) → (rootId, id)` cannot cross workspaces by
   * construction, so a node's parent is always in this same result set: taking
   * every row of a carried session takes every parent with it, and no filter
   * downstream removes rows (the unbinding above rewrites two columns and drops
   * nothing). A tree therefore travels whole or not at all — there is no
   * predicate here that could separate a child from its parent. Row ORDER
   * inside the INSERT is likewise irrelevant: Postgres queues RI checks as
   * AFTER-ROW triggers fired when the statement completes, so a child listed
   * before its parent resolves, exactly as the channel-message self-references
   * do.
   *
   * `agent_workspace_node_revs` is NOT carried; the reason is recorded in
   * ./lib/tenant-export-columns.ts.
   */
  const workspaceNodesData = exportedSessionIdSet.size > 0
    ? await queryRows(db, sql.raw(
        `SELECT * FROM agent_workspace_nodes WHERE "rootId" IN (${toSqlInList(exportedSessionIdSet)})`,
      ))
    : [];
  unbindOutOfBundleTargets(workspaceNodesData, {
    // A pane's thread. The conversations carried are the ones the requested
    // users own plus those on an exported page, so a session owned by a
    // DISCOVERED user can legitimately hold threads that stay behind.
    chat: new Set(conversationIds),
    // A pane's terminal — the shells above, already filtered by owner.
    terminal: new Set(agentShellsData.map((s) => s.id as string)),
    // A pane's page, which may be in a drive this migration does not carry.
    page: pageIdSet,
  });

  // `conversations.agentPageId` FKs `pages` (ON DELETE SET NULL) and is a
  // `type='client'` thread's only page link. A thread whose agent page is
  // outside the bundle becomes page-less rather than a dangling reference —
  // which reads, correctly, as an API thread that has not been used yet.
  nullifyOrphanedPageRefs(conversationsData, pageIdSet, 'agentPageId');

  // `conversations.planPageId` (the durable plan binding, PR #2359) FKs `pages`
  // the same way and for the same reason gets the same treatment — with one
  // extra motive: a plan binding may legitimately point at a page in ANOTHER
  // drive, so it is the reference most likely to fall outside a scoped bundle.
  // Nulling it unbinds the thread, which is exactly what its `ON DELETE SET
  // NULL` means, rather than failing the import on a dangling FK.
  nullifyOrphanedPageRefs(conversationsData, pageIdSet, 'planPageId');

  // Messages from exported users, plus the agent/system-authored rows.
  // `messages.userId` was relaxed to NULLABLE in 0249 (the attribution rule:
  // NULL userId = agent- or system-authored), so an `IN (…)` filter alone now
  // silently drops every agent reply from the bundle. NULL rows have no user
  // reference to dangle, so they are always safe to carry.
  const messagesData = conversationIds.length > 0
    ? await queryRows(db, sql.raw(
        `SELECT * FROM messages WHERE "conversationId" IN (${toSqlInList(conversationIds)}) AND ("userId" IS NULL OR "userId" IN (${allUserIn}))`,
      ))
    : [];
  // `messages.sourceAgentId` FKs `pages` (ON DELETE SET NULL); a value naming
  // a page the bundle does not carry would be a phantom reference in the
  // tenant. A message's own page is its conversation's, and that is nulled
  // with the conversation rows below.
  nullifyOrphanedPageRefs(messagesData, pageIdSet, 'sourceAgentId');

  const filesData = await queryRows(db, sql.raw(
    `SELECT * FROM files WHERE "driveId" IN (${driveIn})`,
  ));
  nullifyOrphanedUserRefs(filesData, allExportedUserIdSet, 'createdBy');
  const fileIds = filesData.map((r) => r.id as string);

  const filePagesData = fileIds.length > 0
    ? await queryRows(db, sql.raw(
        `SELECT * FROM file_pages WHERE "fileId" IN (${toSqlInList(fileIds)})`,
      ))
    : [];
  nullifyOrphanedUserRefs(filePagesData, allExportedUserIdSet, 'linkedBy');

  // Filter page permissions to only include exported users (userId is NOT NULL)
  const pagePermissionsData = await queryRows(db, sql.raw(
    `SELECT * FROM page_permissions WHERE "pageId" IN (${pageIn}) AND "userId" IN (${allUserIn})`,
  ));
  nullifyOrphanedUserRefs(pagePermissionsData, allExportedUserIdSet, 'grantedBy');

  // Tag ASSIGNMENTS on exported pages. (The vocabulary follows below, selected
  // by DRIVE rather than by what these rows happen to reference.)
  // The selection rule lives in `contentTagSelectionWhere` so the validator asks
  // exactly the question this answers; its docblock has the reasoning.
  const contentTagsData = await queryRows(db, sql.raw(
    `SELECT * FROM content_tags WHERE ${contentTagSelectionWhere(
      pageIn,
      driveIn,
      toSqlInList(channelMessageIds),
      toSqlInList(conversationIds),
      allUserIn,
    )}`,
  ));
  nullifyOrphanedUserRefs(contentTagsData, allExportedUserIdSet, 'createdBy');
  // The vocabulary travels by DRIVE, not by which entries happen to be in use.
  // `tags` is drive-scoped now, so a drive's tag list is part of the drive —
  // deriving it from the surviving assignments would silently drop any entry
  // whose last use was removed, and the tenant would come up missing a name,
  // colour and description with nothing to say so. (`tenant-validate.ts` counts
  // the same way, so a narrowed query there would have reported success.)
  const tagsData = await queryRows(db, sql.raw(
    `SELECT * FROM tags WHERE "driveId" IN (${driveIn})`,
  ));
  nullifyOrphanedUserRefs(tagsData, allExportedUserIdSet, 'createdBy');

  // Mentions between exported pages only
  const mentionsData = await queryRows(db, sql.raw(
    `SELECT * FROM mentions WHERE "sourcePageId" IN (${pageIn}) AND "targetPageId" IN (${pageIn})`,
  ));

  // Filter user mentions to only include exported target users (targetUserId is NOT NULL)
  const userMentionsData = await queryRows(db, sql.raw(
    `SELECT * FROM user_mentions WHERE "sourcePageId" IN (${pageIn}) AND "targetUserId" IN (${allUserIn})`,
  ));
  nullifyOrphanedUserRefs(userMentionsData, allExportedUserIdSet, 'mentionedByUserId');

  // Not a favorite whose page or drive stays behind, nor one of a direct message, which is not exported.
  const favoritesData = await queryRows(db, sql.raw(
    `SELECT * FROM favorites WHERE ${favoriteSelectionWhere(userIn, toSqlInList(pageIdSet), carriedDriveIn)}`,
  ));

  /**
   * Organizations & wallets (Spec X-3). Which rows travel — a migrating org
   * whole, a referenced org without its money, personal wallets only with
   * their requested owner — is ./lib/org-wallet-selection.ts, shared with
   * tenant-validate so the two cannot disagree.
   */
  const orgIdSet = new Set(organizationsData.map((o) => o.id as string));
  const migratingOrgIn = toSqlInList(migratingOrgIds(
    organizationsData.map((o) => ({ id: o.id as string, ownerId: o.ownerId as string })),
    userIdSet,
  ));
  const walletCandidates = await queryRows(db, sql.raw(
    `SELECT id, "subjectType", "subjectId", "parentWalletId" FROM wallets`
    + ` WHERE ${walletCandidateWhere(userIn, migratingOrgIn)}`,
  ));
  const walletIdSet = new Set(keptWalletIds(
    walletCandidates.map((w): WalletRef => ({
      id: w.id as string,
      subjectType: w.subjectType as string | null,
      subjectId: w.subjectId as string | null,
      parentWalletId: w.parentWalletId as string | null,
    })),
    { driveIds: new Set(carriedDriveIds), pageIds: pageIdSet },
  ));
  const orgWalletScope: OrgWalletScope = {
    driveIn: carriedDriveIn,
    allUserIn,
    orgIn: toSqlInList(orgIdSet),
    migratingOrgIn,
    walletIn: toSqlInList(walletIdSet),
  };
  const scopedRows = (table: ScopedOrgWalletTable, orderBy: string) => queryRows(db, sql.raw(
    `SELECT * FROM ${table} WHERE ${orgWalletSelectionWhere(table, orgWalletScope)} ORDER BY ${orderBy}`,
  ));

  const orgMembersData = await scopedRows('org_members', 'id');
  nullifyOrphanedUserRefs(orgMembersData, allExportedUserIdSet, 'invitedBy');
  const orgInvitationsData = await scopedRows('org_invitations', 'id');
  nullifyOrphanedUserRefs(orgInvitationsData, allExportedUserIdSet, 'invitedBy');
  const orgSubscriptionsData = await scopedRows('org_subscriptions', 'id');
  const orgSubscriptionFundingData = await scopedRows('org_subscription_funding', 'id');
  const orgDomainsData = await scopedRows('org_domains', 'id');
  nullifyOrphanedUserRefs(orgDomainsData, allExportedUserIdSet, 'createdBy');
  const orgMemberDeparturesData = await scopedRows('org_member_departures', 'id');
  const orgDepartureSuppressionsData = await scopedRows('org_departure_suppressions', 'id');
  const orgGuestHoldsData = await scopedRows('org_guest_holds', 'id');
  nullifyOrphanedUserRefs(orgGuestHoldsData, allExportedUserIdSet, 'requestedBy');
  const driveJoinRequestsData = await scopedRows('drive_join_requests', 'id');
  nullifyOrphanedUserRefs(driveJoinRequestsData, allExportedUserIdSet, 'decidedBy');
  const walletsData = await scopedRows('wallets', 'id');
  const walletFundingLegsData = await scopedRows('wallet_funding_legs', 'id');
  // A donor or funding org that stays behind is dropped from the leg, never the
  // leg itself: the money stays the wallet's, as on account deletion (X-2).
  nullifyOrphanedUserRefs(walletFundingLegsData, allExportedUserIdSet, 'funderUserId');
  nullifyOrphanedRefs(walletFundingLegsData, orgIdSet, 'funderOrgId');
  const walletConsumerCapsData = await scopedRows('wallet_consumer_caps', '"walletId", "consumerKey"');
  const walletDebtNoticesData = await scopedRows('wallet_debt_notices', '"walletId"');
  const walletCapAlertsData = await scopedRows(
    'wallet_cap_alerts',
    '"walletId", "consumerKey", "capWindow", "periodStart", threshold',
  );
  const driveSpendOverridesData = await scopedRows('drive_spend_overrides', '"userId", "driveId"');
  const automationSkipNoticesData = await scopedRows('automation_skip_notices', '"driveId"');
  // SPEND-3's choice travels with a carried wallet and clears otherwise.
  nullifyOrphanedRefs(conversationsData, walletIdSet, 'chosenWalletId');
  nullifyOrphanedRefs(conversationMovesData, walletIdSet, 'previousChosenWalletId');

  // 3. Build SQL — one INSERT per table, in TABLE_IMPORT_ORDER, which is FK
  // order (tenant-export-columns.test.ts derives that from the schema).
  const rowsByTable: Record<ExportTableName, Record<string, unknown>[]> = {
    users: usersData,
    user_profiles: userProfilesData,
    organizations: organizationsData,
    drives: drivesData,
    imago_drive_access: imagoDriveAccessData,
    drive_roles: driveRolesData,
    drive_members: driveMembersData,
    pages: pagesData,
    user_builtin_agents: builtinAgentsData,
    tags: tagsData,
    agent_workspaces: agentSessionsData,
    agent_workspace_shells: agentShellsData,
    agent_workspace_nodes: workspaceNodesData,
    conversations: conversationsData,
    conversation_moves: conversationMovesData,
    messages: messagesData,
    channel_messages: channelMessagesData,
    channel_message_reactions: channelReactionsData,
    channel_read_status: channelReadStatusData,
    content_tags: contentTagsData,
    files: filesData,
    file_pages: filePagesData,
    page_permissions: pagePermissionsData,
    mentions: mentionsData,
    user_mentions: userMentionsData,
    favorites: favoritesData,
    org_members: orgMembersData,
    org_invitations: orgInvitationsData,
    org_subscriptions: orgSubscriptionsData,
    org_subscription_funding: orgSubscriptionFundingData,
    org_domains: orgDomainsData,
    org_member_departures: orgMemberDeparturesData,
    org_departure_suppressions: orgDepartureSuppressionsData,
    org_guest_holds: orgGuestHoldsData,
    drive_join_requests: driveJoinRequestsData,
    wallets: walletsData,
    wallet_funding_legs: walletFundingLegsData,
    wallet_consumer_caps: walletConsumerCapsData,
    wallet_debt_notices: walletDebtNoticesData,
    wallet_cap_alerts: walletCapAlertsData,
    drive_spend_overrides: driveSpendOverridesData,
    automation_skip_notices: automationSkipNoticesData,
  };

  const sqlParts: string[] = [
    '-- PageSpace Tenant Data Export',
    `-- Exported at: ${new Date().toISOString()}`,
    `-- Users: ${userIds.join(', ')}`,
    '',
    'BEGIN;',
    '',
    existingHomeCheck(
      homeDrivesData.map((d) => ({ id: d.id as string, ownerId: d.ownerId as string })),
      builtinAgentsData.map((a) => ({ id: a.id as string, userId: a.userId as string })),
    ),
  ];
  for (const table of TABLE_IMPORT_ORDER) {
    sqlParts.push(table === 'conversation_moves'
      ? buildConversationMovesInsert(cols(table), rowsByTable[table])
      : buildInsert(table, cols(table), rowsByTable[table], CONFLICT_TARGETS[table]));
    // `drives` and `pages` reference each other, so neither insert can carry
    // its forward FK. The drive's page pointers (`homePageId`,
    // `not_found_page_id`) are set here, once the pages exist.
    if (table === 'pages') {
      sqlParts.push(buildDeferredUpdate('drives', deferredColumns('drives'), drivesData));
    }
  }
  sqlParts.push('', 'COMMIT;', '');

  const sqlContent = sqlParts.filter(Boolean).join('\n');

  // 4. Build manifest
  const tableCounts = Object.fromEntries(
    TABLE_IMPORT_ORDER.map((table) => [manifestKey(table), rowsByTable[table].length]),
  ) as ManifestTableCounts;

  // 5. Copy file blobs and compute checksums
  const fileChecksums = [];
  let totalFileBytes = 0;

  if (!dryRun) {
    await mkdir(path.join(outputDir, 'files'), { recursive: true });
  }

  for (const file of filesData) {
    const storagePath = file.storagePath as string | null;
    if (!storagePath) continue;

    // Path containment: reject storagePath with traversal (e.g. ../../etc/passwd)
    const srcPath = await resolvePathWithin(fileStoragePath, storagePath);
    if (!srcPath) {
      console.warn(`WARNING: skipping file with path traversal in storagePath: ${storagePath}`);
      continue;
    }

    if (!existsSync(srcPath)) {
      console.warn(`WARNING: source file not found, skipping: ${srcPath}`);
      continue;
    }

    const destPath = await resolvePathWithin(path.join(outputDir, 'files'), storagePath);
    if (!destPath) {
      console.warn(`WARNING: skipping file with unsafe destination path: ${storagePath}`);
      continue;
    }

    if (!dryRun) {
      await mkdir(path.dirname(destPath), { recursive: true });
      await copyFile(srcPath, destPath);
    }

    const checksum = await computeFileChecksum(srcPath, storagePath);
    fileChecksums.push(checksum);
    totalFileBytes += checksum.sizeBytes;
  }

  const manifest: ExportManifest = {
    version: 1,
    exportedAt: new Date().toISOString(),
    exportedUsers: userIds,
    tableCounts,
    fileChecksums,
    totalFileBytes,
  };

  // 6. Write output
  if (!dryRun) {
    await mkdir(outputDir, { recursive: true });
    await writeFile(path.join(outputDir, 'data.sql'), sqlContent, 'utf-8');
    await writeManifest(outputDir, manifest);
  }

  return { manifest, sqlStatements: sqlContent, workspacesLeftBehind: leftBehind.count as number };
}

// ─── CLI entry point ──────────────────────────────

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const getArg = (name: string): string | undefined => {
    const idx = args.indexOf(`--${name}`);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  const usersArg = getArg('users');
  const outputDir = getArg('output');
  const databaseUrl = getArg('database-url') || process.env.DATABASE_URL;
  const fileStoragePath = getArg('file-storage-path') || process.env.FILE_STORAGE_PATH || './uploads';
  const dryRun = args.includes('--dry-run');

  if (!usersArg || !outputDir) {
    console.error('Usage: tenant-export.ts --users user1,user2 --output ./bundle/ [--database-url ...] [--dry-run]');
    process.exit(1);
  }

  if (!databaseUrl) {
    console.error('Error: --database-url or DATABASE_URL env var required');
    process.exit(1);
  }

  const userIds = usersArg.split(',').map((s) => s.trim()).filter(Boolean);
  validateIds(userIds, 'user ID');

  console.log(`Exporting data for ${userIds.length} users...`);
  if (dryRun) console.log('[DRY RUN] No files will be written.');

  const result = await runExport({
    userIds,
    outputDir,
    fileStoragePath,
    databaseUrl,
    dryRun,
  });

  console.log('\nExport summary:');
  for (const [table, count] of Object.entries(result.manifest.tableCounts)) {
    if (count > 0) console.log(`  ${table}: ${count} rows`);
  }
  console.log(`  Files: ${result.manifest.fileChecksums.length} (${result.manifest.totalFileBytes} bytes)`);

  if (result.workspacesLeftBehind > 0) {
    console.warn(
      `\nWARNING: ${result.workspacesLeftBehind} agent workspace(s) are not in this bundle because their drive is not`
      + ' (assistant sessions live in a Home drive). Their chats are included; their pane layout and saved terminal output are not.',
    );
  }

  if (!dryRun) {
    console.log(`\nBundle written to: ${outputDir}`);
  }
}

// Only run CLI when executed directly
const isDirectExecution = process.argv[1]?.endsWith('tenant-export.ts');
if (isDirectExecution) {
  main().catch((err) => {
    console.error('Export failed:', err);
    process.exit(1);
  });
}
