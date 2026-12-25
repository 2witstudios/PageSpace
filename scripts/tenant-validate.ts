#!/usr/bin/env bun
/**
 * Post-migration validation tool.
 *
 * Compares source (shared) and target (tenant) databases to verify
 * migration integrity: row counts, ID presence, and file checksums.
 *
 * Usage:
 *   tsx scripts/tenant-validate.ts \
 *     --source-url postgres://shared:5432/pagespace \
 *     --target-url postgres://tenant:5432/pagespace \
 *     --users user1,user2 \
 *     [--source-file-path /data/shared/files] \
 *     [--target-file-path /data/tenant/files]
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { sql } from 'drizzle-orm';
import { accessSync, constants, existsSync, readdirSync, realpathSync, statSync } from 'fs';
import path from 'path';
import { resolvePathWithin } from '@pagespace/lib/security/path-validator';
import type { ValidateOptions, ValidationResult, DbClient } from './lib/migration-types';
import { TABLE_IMPORT_ORDER } from './lib/migration-types';
import {
  fileChecksum,
  toSqlInList,
  validateIds,
  conversationSelectionWhere,
  contentTagSelectionWhere,
  workspaceSelectionWhere,
} from './lib/migration-utils';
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
  favoriteSelectionWhere,
  homeImagoPagesQuery,
  imagoDriveAccessSelectionWhere,
  imagoPointerSelectionWhere,
  pageSelectionWhere,
} from './lib/imago-page-selection';

async function queryIds(
  db: DbClient,
  query: ReturnType<typeof sql>,
): Promise<string[]> {
  const result = await db.execute(query);
  return (result.rows as Record<string, unknown>[]).map((r) => r.id as string);
}

/**
 * Compare a single table between source and target by ID.
 */
async function validateTable(
  sourceDb: DbClient,
  targetDb: DbClient,
  tableName: string,
  idQuery: ReturnType<typeof sql>,
): Promise<ValidationResult> {
  const sourceIds = await queryIds(sourceDb, idQuery);
  const sourceIdSet = new Set(sourceIds);

  const targetIds = await queryIds(targetDb, idQuery);
  const targetIdSet = new Set(targetIds);

  const missingIds = [...sourceIdSet].filter((id) => !targetIdSet.has(id));
  const extraIds = [...targetIdSet].filter((id) => !sourceIdSet.has(id));

  return {
    passed: missingIds.length === 0 && extraIds.length === 0,
    table: tableName,
    sourceCount: sourceIds.length,
    targetCount: targetIds.length,
    missingIds,
    extraIds,
  };
}

/**
 * Compare a table with a composite primary key using row counts.
 */
async function validateTableCount(
  sourceDb: DbClient,
  targetDb: DbClient,
  tableName: string,
  countQuery: ReturnType<typeof sql>,
): Promise<ValidationResult> {
  const srcResult = await sourceDb.execute(countQuery);
  const tgtResult = await targetDb.execute(countQuery);
  const sourceCount = Number((srcResult.rows as Record<string, unknown>[])[0]?.count ?? 0);
  const targetCount = Number((tgtResult.rows as Record<string, unknown>[])[0]?.count ?? 0);

  return {
    passed: sourceCount === targetCount,
    table: tableName,
    sourceCount,
    targetCount,
    missingIds: [],
    extraIds: sourceCount !== targetCount
      ? [`count mismatch: source=${sourceCount}, target=${targetCount}`]
      : [],
  };
}

export interface FullValidationResult {
  passed: boolean;
  tableResults: ValidationResult[];
  fileResults: {
    passed: boolean;
    mismatches: { file: string; reason: string }[];
    /**
     * Blobs the validator declined to compare, mirroring a skip the export
     * made. Reported because `passed: true` otherwise means only "everything I
     * chose to compare matched", with no machine-readable record of how much
     * was declined — and the skips exist precisely where the export and the
     * validator could disagree about a file. A run that compared nothing now
     * says so instead of looking identical to a run that compared everything.
     */
    skipped: { file: string; reason: string }[];
  };
}

/**
 * A path that exists, is a directory, and can actually be listed AND descended.
 *
 * `readdirSync`, not `statSync`: stat needs no permission on the directory
 * itself, so a mode-000 root passes an `isDirectory()` check while every row
 * underneath it still fails to resolve — the same silent green as a missing
 * root, one shape over. Not exotic: the canonical deployment root is a
 * root-owned Docker volume (`infrastructure/docker-compose.tenant.yml`), and a
 * validator run as a non-root user against it lands exactly here.
 *
 * `accessSync` as well as `readdirSync`, because listing and descending are
 * different permissions — see the comment on the call.
 *
 * This is also what the surrounding messages already claimed, so it closes the
 * gap between what the code said and what it checked.
 */
function isUsableDirectory(candidate: string): boolean {
  try {
    readdirSync(candidate);
    // READ IS NOT SEARCH. `readdirSync` needs only r on the directory, but
    // every `existsSync`/`open` of a descendant needs x (search) as well. A
    // mode-0444 root therefore LISTS fine while every blob under it fails to
    // resolve — each row is recorded as a skip, this check calls the root
    // usable, and the run reports success having compared nothing. Same
    // false-PASS class as a missing root, one permission bit over, and it is
    // exactly what a non-root validator hits against a root-owned volume whose
    // execute bits were dropped.
    accessSync(candidate, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the two storage roots are the same directory.
 *
 * Extracted and exported so the guard is TESTABLE in isolation. Its resolution
 * rules are subtle enough to deserve their own cases, and the previous round of
 * this work shipped an untestable guarantee that turned out to be theatre — an
 * arity assertion a defaulted parameter walked straight past. A guard whose
 * whole job is to stop a false pass should not itself be unverified.
 *
 * `realpathSync` rather than a string compare so two spellings of one directory
 * — a symlink, a relative path, a trailing slash — cannot slip through, and
 * then (st_dev, st_ino) for the aliases realpath CANNOT collapse, such as two
 * bind mounts of one volume. Falls back to string equality when either path
 * does not resolve, since a nonexistent root is caught by the
 * readable-directory check instead and this one should not throw on the way
 * there.
 */
export function isSameStorageRoot(sourceRoot: string, targetRoot: string): boolean {
  try {
    if (realpathSync(sourceRoot) === realpathSync(targetRoot)) return true;
  } catch {
    return sourceRoot === targetRoot;
  }

  // RESOLVED PATHS ARE NOT IDENTITY. Two bind mounts of one Docker volume —
  // the canonical tenant topology, `infrastructure/docker-compose.tenant.yml`
  // mounts the storage volume by name — are two distinct mount-point pathnames
  // that `realpathSync` has no reason to collapse. The string compare above
  // returns false, the loop then hashes every blob through two aliases of the
  // same directory, and the migration is reported as verified against an
  // independent target copy that does not exist.
  //
  // (st_dev, st_ino) is the filesystem's own answer to "is this the same
  // directory", and it sees through mounts, firmlinks, and any other aliasing
  // that leaves the pathnames different. Wrapped separately so an unresolvable
  // root still falls back to the string compare rather than throwing.
  try {
    const source = statSync(sourceRoot);
    const target = statSync(targetRoot);
    return source.dev === target.dev && source.ino === target.ino;
  } catch {
    return sourceRoot === targetRoot;
  }
}

/**
 * The SOURCE storage root.
 *
 * `FILE_STORAGE_PATH` is deliberately NOT in this chain, and that is the
 * opposite of what it looks like it should be. The export
 * (tenant-export.ts:692) and the import (tenant-import.ts:137) both read it,
 * and "mirror the export" argues for reading it here too — I made that change
 * and it was wrong.
 *
 * The variable names the storage root of WHATEVER HOST YOU ARE STANDING ON. A
 * validator needs TWO roots, source and target, and it naturally runs on the
 * TARGET host after the import — where `FILE_STORAGE_PATH` is the target root
 * that the import just used. Letting it fill the SOURCE slot there makes both
 * sides read the same directory: every checksum matches, nothing is actually
 * compared, and the run is green. A silent self-comparison is a worse outcome
 * than the drift it was meant to fix, which surfaces as a loud failure via the
 * nothing-was-compared check below.
 *
 * So the source root must be passed explicitly. Kept as a function so a test
 * can set `FILE_STORAGE_PATH` and assert the result is unchanged — an arity
 * check is not enough, because a DEFAULTED second parameter
 * (`envValue = process.env.FILE_STORAGE_PATH`) reintroduces the bug and leaves
 * `Function.length` at 1.
 */
export function resolveSourceStorageRoot(argValue: string | undefined): string {
  return argValue || './uploads';
}

/**
 * Run full validation comparing source and target databases.
 */
export async function runValidation(
  options: ValidateOptions,
): Promise<FullValidationResult> {
  const sourcePool = new Pool({ connectionString: options.sourceDatabaseUrl });
  const targetPool = new Pool({ connectionString: options.targetDatabaseUrl });
  const sourceDb = drizzle(sourcePool);
  const targetDb = drizzle(targetPool);

  try {
    return await validateData(sourceDb, targetDb, options);
  } finally {
    await sourcePool.end();
    await targetPool.end();
  }
}

export async function validateData(
  sourceDb: DbClient,
  targetDb: DbClient,
  options: ValidateOptions,
): Promise<FullValidationResult> {
  const { userIds, sourceFileStoragePath, targetFileStoragePath } = options;
  const userIn = toSqlInList(userIds);

  // Discover drives from source
  const driveRows = await sourceDb.execute(
    sql.raw(`SELECT DISTINCT "driveId" FROM drive_members WHERE "userId" IN (${userIn})`),
  );
  const driveIds = (driveRows.rows as Record<string, unknown>[]).map((r) => r.driveId as string);
  const driveIn = toSqlInList(driveIds);

  // Get page IDs from source
  const pageRows = await sourceDb.execute(
    sql.raw(`SELECT id FROM pages WHERE "driveId" IN (${driveIn})`),
  );
  const pageIds = (pageRows.rows as Record<string, unknown>[]).map((r) => r.id as string);
  const pageIn = toSqlInList(pageIds);

  // The Imago pages carried out of a Home drive, by the exporter's own rule (./lib/imago-page-selection.ts). `driveIn`
  // and `pageIn` stay the member drives and their pages, as in the exporter.
  const homeImagoPages = (await sourceDb.execute(sql.raw(homeImagoPagesQuery(userIn)))).rows as { id: string; driveId: string }[];
  const carriedDriveIds = [...new Set([...driveIds, ...homeImagoPages.map((p) => p.driveId)])];
  const carriedDriveIn = toSqlInList(carriedDriveIds);
  const carriedPageIds = [...new Set([...pageIds, ...homeImagoPages.map((p) => p.id)])];

  // Get channel message IDs for reaction validation
  const channelMsgRows = await sourceDb.execute(
    sql.raw(`SELECT id FROM channel_messages WHERE "pageId" IN (${pageIn})`),
  );
  const channelMsgIds = (channelMsgRows.rows as Record<string, unknown>[]).map((r) => r.id as string);
  const channelMsgIn = toSqlInList(channelMsgIds);

  // THE CONVERSATIONS THE EXPORT ACTUALLY CARRIED — the shared predicate, not
  // a re-typed subset of it. This was `WHERE "userId" IN (userIn)` alone, which
  // silently dropped the two page arms the exporter has always had, so every
  // downstream list built from it (messages, workspaces, shells) validated a
  // NARROWER population than the bundle contained. Rows outside it were
  // compared on neither the source nor the target side, which is not a missed
  // check but a false PASS: `[PASS] messages` printed even when the import had
  // dropped every message of a page chat started by a drive member outside
  // `--user-ids`.
  const convoRows = await sourceDb.execute(
    sql.raw(`SELECT id FROM conversations WHERE ${conversationSelectionWhere(userIn, pageIn)}`),
  );
  const convoIds = (convoRows.rows as Record<string, unknown>[]).map((r) => r.id as string);
  const convoIn = toSqlInList(convoIds);

  // The import records a move only for a chat that is on a page in the target (`buildConversationMovesInsert`).
  const movableConvoIds = (await targetDb.execute(
    sql.raw(`SELECT id FROM conversations WHERE id IN (${convoIn}) AND type = 'page'`),
  )).rows.map((r) => (r as { id: string }).id);

  // The export's `allExportedUserIdSet` — the requested users PLUS everyone
  // DISCOVERED alongside them. Validating on the requested set alone left a
  // discovered user's workspace, and its shells' `coldTail` terminal
  // scrollback, carried but never checked.
  // BOTH discovery arms, which the comment above already claimed and the code
  // did not do: tenant-export.ts seeds `referencedUserIds` from the CHANNEL
  // MESSAGE authors as well as the conversation owners. Omitting the channel arm
  // made this set strictly narrower than the one the exporter scopes on, so
  // anything checked against it asks a narrower question than the bundle
  // answers — the same drift the shared selection helpers exist to prevent.
  // …and the third arm the exporter has: every carried drive's lead and org's Owner.
  const discoveredUserRows = await sourceDb.execute(
    sql.raw(
      `SELECT DISTINCT "userId" AS id FROM conversations WHERE id IN (${convoIn})`
      + ` UNION SELECT DISTINCT "userId" AS id FROM channel_messages WHERE "pageId" IN (${pageIn})`
      + ` UNION SELECT "ownerId" AS id FROM drives WHERE id IN (${driveIn})`
      + ` UNION SELECT "ownerId" AS id FROM organizations WHERE ${orgSelectionWhere(driveIn, userIn)}`,
    ),
  );
  const exportedUserIds = new Set<string>(userIds);
  for (const row of discoveredUserRows.rows as Record<string, unknown>[]) {
    if (row.id) exportedUserIds.add(row.id as string);
  }
  const exportedUserIn = toSqlInList(exportedUserIds);

  // The exporter's rule, IMPORTED rather than restated — see
  // `contentTagSelectionWhere`, whose docblock records the divergence that
  // happens when this is re-typed here instead.
  const contentTagWhere = contentTagSelectionWhere(pageIn, driveIn, channelMsgIn, convoIn, exportedUserIn);

  // The org and wallet scope, by the exporter's own rule (./lib/org-wallet-selection.ts).
  const orgRows = (await sourceDb.execute(
    sql.raw(`SELECT id, "ownerId" FROM organizations WHERE ${orgSelectionWhere(driveIn, userIn)}`),
  )).rows as { id: string; ownerId: string }[];
  const migratingOrgIn = toSqlInList(migratingOrgIds(orgRows, new Set(userIds)));
  const walletCandidates = (await sourceDb.execute(
    sql.raw(
      `SELECT id, "subjectType", "subjectId", "parentWalletId" FROM wallets`
      + ` WHERE ${walletCandidateWhere(userIn, migratingOrgIn)}`,
    ),
  )).rows as unknown as WalletRef[];
  const orgWalletScope: OrgWalletScope = {
    driveIn: carriedDriveIn,
    allUserIn: exportedUserIn,
    orgIn: toSqlInList(orgRows.map((o) => o.id)),
    migratingOrgIn,
    walletIn: toSqlInList(keptWalletIds(walletCandidates, { driveIds: new Set(carriedDriveIds), pageIds: new Set(carriedPageIds) })),
  };
  const scoped = (table: ScopedOrgWalletTable, idExpr = 'id') =>
    sql.raw(`SELECT ${idExpr} AS id FROM ${table} WHERE ${orgWalletSelectionWhere(table, orgWalletScope)}`);

  /**
   * ID-based queries for tables with a single PK.
   *
   * EVERY query here must reproduce its counterpart in tenant-export.ts IN
   * FULL — not "plus the user filter", which is how the first sweep was framed
   * and is why it missed two of these.
   *
   * Six were wrong. Five under-filtered relative to the export
   * (`messages`, `page_permissions`, `user_mentions`,
   * `channel_message_reactions` on the row's USER; `mentions` on its TARGET
   * PAGE), so the source side counted rows the bundle deliberately never
   * carried, they showed up as MISSING, and `allTablesPassed` turned a CORRECT
   * migration into a reported failure.
   *
   * `users` was wrong in the OPPOSITE and more dangerous direction: it checked
   * only the REQUESTED users while the bundle carries the discovered ones too,
   * so a discovered user's row was compared on neither side and a dropped row
   * would still have printed [PASS].
   *
   * Same defect the shared `conversationSelectionWhere` /
   * `workspaceSelectionWhere` / `contentTagSelectionWhere` helpers exist to
   * stop, in the queries that never got a helper. When adding a query here,
   * read the exporter's line for that table and copy every arm of it.
   *
   * `exportedUserIn` is the exporter's `allExportedUserIdSet` — requested users
   * plus everyone discovered with them — which is why it is built above rather
   * than using the narrower requested-only `userIn`.
   */
  const idQueries: Record<string, ReturnType<typeof sql>> = {
    // `exportedUserIn`, NOT `userIn`. The bundle carries the requested users
    // PLUS everyone discovered with them, so checking only the requested set
    // leaves a discovered user's row compared on NEITHER side: if the import
    // dropped it, this still prints [PASS]. That is the opposite and more
    // dangerous direction from the rest of this map — a false pass rather than
    // a false failure — and it is the same scar `workspaceSelectionWhere`
    // records for `agent_workspaces`.
    users: sql.raw(`SELECT id FROM users WHERE id IN (${exportedUserIn})`),
    user_profiles: sql.raw(`SELECT "userId" AS id FROM user_profiles WHERE "userId" IN (${userIn})`),
    drives: sql.raw(`SELECT id FROM drives WHERE id IN (${carriedDriveIn})`),
    // By person and drive, not by the choice itself: people may change it in the tenant, and an import leaves theirs.
    imago_drive_access: sql.raw(
      `SELECT "userId" || ':' || "driveId" AS id FROM imago_drive_access WHERE ${imagoDriveAccessSelectionWhere(userIn, carriedDriveIn)}`,
    ),
    drive_roles: sql.raw(`SELECT id FROM drive_roles WHERE "driveId" IN (${driveIn})`),
    drive_members: sql.raw(`SELECT id FROM drive_members WHERE "driveId" IN (${driveIn}) AND "userId" IN (${userIn})`),
    pages: sql.raw(`SELECT id FROM pages WHERE ${pageSelectionWhere(driveIn, toSqlInList(homeImagoPages.map((p) => p.id)))}`),
    user_builtin_agents: sql.raw(
      `SELECT id FROM user_builtin_agents WHERE ${imagoPointerSelectionWhere(userIn, toSqlInList(carriedPageIds))}`,
    ),
    // Mirrors the exporter's tag rules exactly (tenant-export.ts): the
    // VOCABULARY travels by drive, whether or not anything still references an
    // entry; the ASSIGNMENTS are taken by page, then narrowed to those whose
    // message FK — if it has one — points at a message the bundle also carries.
    // The assignment rule is written as one shared predicate so the two files
    // cannot drift into disagreeing about what the bundle contains.
    tags: sql.raw(`SELECT id FROM tags WHERE "driveId" IN (${driveIn})`),
    content_tags: sql.raw(`SELECT id FROM content_tags WHERE ${contentTagWhere}`),
    channel_messages: sql.raw(`SELECT id FROM channel_messages WHERE "pageId" IN (${pageIn})`),
    channel_message_reactions: sql.raw(
      `SELECT id FROM channel_message_reactions WHERE "messageId" IN (${channelMsgIn})`
      + ` AND "userId" IN (${exportedUserIn})`,
    ),
    // The export's rule, from the shared helper: the sessions the EXPORTED
    // conversations are bound to, in an EXPORTED drive and owned by an EXPORTED
    // user (requested or discovered) — matching `allExportedUserIdSet` on the
    // export side.
    agent_workspaces: sql.raw(
      `SELECT id FROM agent_workspaces WHERE ${workspaceSelectionWhere(exportedUserIn, driveIn, convoIn)}`,
    ),
    // The shells of those same sessions, owned by an exported user.
    agent_workspace_shells: sql.raw(
      `SELECT id FROM agent_workspace_shells WHERE "ownerId" IN (${exportedUserIn})`
      + ` AND "workspaceId" IN (SELECT id FROM agent_workspaces WHERE ${workspaceSelectionWhere(exportedUserIn, driveIn, convoIn)})`,
    ),
    // The trees of those same sessions — every row, since the exporter takes a
    // workspace's nodes whole. Identity here is the COMPOUND key: node ids are
    // client-minted and unique per workspace only, so two sessions may
    // legitimately hold the same `id` and comparing on `id` alone would report
    // one of them missing. Rendering `rootId:id` as the compared value keeps
    // this a per-ROW comparison rather than the weaker count check the other
    // composite-key tables settle for.
    agent_workspace_nodes: sql.raw(
      `SELECT "rootId" || ':' || id AS id FROM agent_workspace_nodes`
      + ` WHERE "rootId" IN (SELECT id FROM agent_workspaces WHERE ${workspaceSelectionWhere(exportedUserIn, driveIn, convoIn)})`,
    ),
    // The same shared predicate the exporter and `convoIn` above both use, so
    // these three can no longer disagree about what the bundle contains.
    conversations: sql.raw(
      `SELECT id FROM conversations WHERE ${conversationSelectionWhere(userIn, pageIn)}`,
    ),
    conversation_moves: sql.raw(
      `SELECT "conversationId" AS id FROM conversation_moves WHERE "conversationId" IN (${toSqlInList(movableConvoIds)})`,
    ),
    messages: sql.raw(
      `SELECT id FROM messages WHERE "conversationId" IN (${convoIn})`
      + ` AND ("userId" IS NULL OR "userId" IN (${exportedUserIn}))`,
    ),
    files: sql.raw(`SELECT id FROM files WHERE "driveId" IN (${driveIn})`),
    page_permissions: sql.raw(
      `SELECT id FROM page_permissions WHERE "pageId" IN (${pageIn})`
      + ` AND "userId" IN (${exportedUserIn})`,
    ),
    // Both endpoints, as the exporter requires. A mention pointing OUT of the
    // exported page set is deliberately not carried, so selecting on the source
    // page alone counts a row the bundle never held and fails a correct
    // migration. This one is a PAGE filter, which is why framing the previous
    // sweep as "the exporter's user filter" missed it.
    mentions: sql.raw(
      `SELECT id FROM mentions WHERE "sourcePageId" IN (${pageIn})`
      + ` AND "targetPageId" IN (${pageIn})`,
    ),
    user_mentions: sql.raw(
      `SELECT id FROM user_mentions WHERE "sourcePageId" IN (${pageIn})`
      + ` AND "targetUserId" IN (${exportedUserIn})`,
    ),
    favorites: sql.raw(`SELECT id FROM favorites WHERE ${favoriteSelectionWhere(userIn, toSqlInList(carriedPageIds), carriedDriveIn)}`),
    // Organizations & wallets (Spec X-3), every one by the exporter's shared rule. The
    // composite-key tables render their key as one compared value, like the nodes above.
    organizations: sql.raw(`SELECT id FROM organizations WHERE ${orgSelectionWhere(driveIn, userIn)}`),
    org_members: scoped('org_members'),
    org_invitations: scoped('org_invitations'),
    org_subscriptions: scoped('org_subscriptions'),
    org_subscription_funding: scoped('org_subscription_funding'),
    org_domains: scoped('org_domains'),
    org_member_departures: scoped('org_member_departures'),
    org_departure_suppressions: scoped('org_departure_suppressions'),
    org_guest_holds: scoped('org_guest_holds'),
    drive_join_requests: scoped('drive_join_requests'),
    wallets: scoped('wallets'),
    wallet_funding_legs: scoped('wallet_funding_legs'),
    wallet_consumer_caps: scoped('wallet_consumer_caps', `"walletId" || ':' || "consumerKey"`),
    wallet_debt_notices: scoped('wallet_debt_notices', '"walletId"'),
    wallet_cap_alerts: scoped(
      'wallet_cap_alerts',
      `"walletId" || ':' || "consumerKey" || ':' || "capWindow" || ':' || "periodStart"::text || ':' || threshold::text`,
    ),
    drive_spend_overrides: scoped('drive_spend_overrides', `"userId" || ':' || "driveId"`),
    automation_skip_notices: scoped('automation_skip_notices', '"driveId"'),
  };

  // Count-based queries for composite-key tables
  const countQueries: Record<string, ReturnType<typeof sql>> = {
    file_pages: sql.raw(`SELECT count(*) AS count FROM file_pages WHERE "fileId" IN (SELECT id FROM files WHERE "driveId" IN (${driveIn}))`),
    channel_read_status: sql.raw(`SELECT count(*) AS count FROM channel_read_status WHERE "userId" IN (${userIn}) AND "channelId" IN (${pageIn})`),
  };

  // Validate all tables in import order
  const tableResults: ValidationResult[] = [];

  for (const table of TABLE_IMPORT_ORDER) {
    if (idQueries[table]) {
      tableResults.push(await validateTable(sourceDb, targetDb, table, idQueries[table]));
    } else if (countQueries[table]) {
      tableResults.push(await validateTableCount(sourceDb, targetDb, table, countQueries[table]));
    }
  }

  // Validate file blobs
  const fileMismatches: { file: string; reason: string }[] = [];

  const fileStorageRows = await sourceDb.execute(
    sql.raw(`SELECT id, "storagePath" FROM files WHERE "driveId" IN (${driveIn}) AND "storagePath" IS NOT NULL`),
  );
  const fileStorageData = fileStorageRows.rows as Record<string, unknown>[];

  // ONE ARM OF THE EXPORT'S FILE SKIPPING IS NOT MIRRORED, and cannot be from
  // here: the export also skips a row whose DESTINATION path fails
  // `resolvePathWithin(outputDir/files, storagePath)`, and `validateData` is
  // not given the bundle directory, so it cannot ask that question. It is only
  // reachable once the source resolve and the source `existsSync` have both
  // passed.
  //
  // The durable fix for this whole comparison is to validate against
  // `manifest.fileChecksums` — the export's own record of exactly what it
  // carried, already written and already readable via `validateChecksums` —
  // rather than re-deriving the decision from the source database and disk.
  // That is the move the shared selection helpers made for the queries, and it
  // needs the bundle dir in `ValidateOptions`, so it belongs to a change that
  // owns that API rather than being smuggled in here.

  const fileSkips: { file: string; reason: string }[] = [];

  for (const file of fileStorageData) {
    const storagePath = file.storagePath as string;
    // `resolvePathWithin`, not `path.join`, because that is what the EXPORT
    // uses to resolve the source blob. It returns null for `..`/`.` segments,
    // absolute paths, malformed encodings, and — the case that actually bites —
    // a symlink escaping the storage root, and the export SKIPS such a row
    // ("WARNING: skipping file with path traversal in storagePath").
    //
    // A raw join here follows the symlink, finds the file, and then faults the
    // row as 'missing in target': the bundle correctly did not carry it, and
    // the migration is reported as broken. Same class as everything else in
    // this file — the validator re-deriving a decision instead of reproducing
    // the exporter's.
    const resolvedSrc = await resolvePathWithin(sourceFileStoragePath, storagePath);
    if (!resolvedSrc) {
      console.warn(`WARNING: did not resolve inside the source storage root, not compared: ${storagePath}`);
      fileSkips.push({ file: storagePath, reason: 'did not resolve inside the source storage root' });
      continue;
    }
    const srcPath = resolvedSrc;
    const tgtPath = path.join(targetFileStoragePath, storagePath);

    // SOURCE FIRST. If the source blob is not on disk, tenant-export.ts skipped
    // this row outright ("WARNING: source file not found, skipping"), so the
    // bundle legitimately does not carry it and there is nothing to compare.
    //
    // Testing the TARGET first reported exactly that row as 'missing in
    // target' and failed a correct migration — the same false-failure class as
    // the query asymmetries above, in the one check that is not a query, which
    // is why sweeping the query maps did not reach it. An orphaned `files` row
    // (row present, blob long gone) is common enough that this was not
    // hypothetical.
    if (!existsSync(srcPath)) {
      console.warn(`WARNING: source file not found, not compared: ${srcPath}`);
      fileSkips.push({ file: storagePath, reason: 'source blob not on disk (the export skips these rows)' });
      continue;
    }

    if (!existsSync(tgtPath)) {
      fileMismatches.push({ file: storagePath, reason: 'missing in target' });
      continue;
    }

    // A BLOB THAT WILL NOT READ IS ONE FINDING, NOT THE END OF THE RUN.
    // `fileChecksum` streams the file and rejects on any read error — EACCES on
    // a root-owned blob inside a readable directory, EISDIR, EIO. Letting that
    // reject escape `validateData` threw away every table result and every file
    // finding already computed, so an operator chasing one unreadable file lost
    // the entire verdict. Recorded as a mismatch (it is emphatically not a
    // clean comparison) and the loop carries on.
    let srcHash: string;
    let tgtHash: string;
    try {
      srcHash = await fileChecksum(srcPath);
      tgtHash = await fileChecksum(tgtPath);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      fileMismatches.push({ file: storagePath, reason: `could not be read for comparison: ${reason}` });
      continue;
    }

    if (srcHash !== tgtHash) {
      fileMismatches.push({ file: storagePath, reason: `checksum mismatch (source: ${srcHash}, target: ${tgtHash})` });
    }
  }

  // AN UNUSABLE SOURCE ROOT is a failure, not a pass.
  //
  // The first attempt checked only `existsSync`, which closes one of three
  // shapes. A root that is a REGULAR FILE also leaves every row skipped:
  // `resolvePathWithin` walks up to the first existing ancestor, which is the
  // base itself, returns non-null, and then `existsSync(srcPath)` fails. Both
  // are ordinary operator error and both used to report `passed: true`.
  // (Verified by running `validateData` against each.)
  //
  // The third shape — a root that exists, is a directory, but is the WRONG one
  // — is NOT closed here, and deliberately so. Counting skips instead
  // (`every row was skipped`) was the obvious generalisation and it is wrong:
  // a bundle whose only blob was legitimately skipped, because the row is
  // orphaned or its storagePath is genuinely unsafe, also skips every row. That
  // rule fails correct migrations, which is the exact class this file is full
  // of regressions for; two tests below assert those runs stay green.
  //
  // Nothing on disk distinguishes "wrong directory" from "right directory whose
  // blobs are all legitimately absent". Only `manifest.fileChecksums` — the
  // export's record of what it actually carried — does, which is the same
  // reason it is the durable fix for this whole comparison. `fileResults.skipped`
  // is the interim signal: a run that skipped everything says so.
  if (fileStorageData.length > 0 && !isUsableDirectory(sourceFileStoragePath)) {
    fileMismatches.push({
      file: sourceFileStoragePath,
      reason: 'source file storage path is not a readable, searchable directory — nothing could be compared',
    });
  }

  // A SELF-COMPARISON is the same false pass, reached from the other side.
  //
  // Both CLI roots default to `./uploads`, so running the validator on the
  // target host after an import with neither path flag points both sides at one
  // directory: every checksum matches itself and the run reports success having
  // compared nothing. Removing `FILE_STORAGE_PATH` from the source fallback
  // closed one route to that; the defaults are the other.
  //
  // Gated on `fileStorageData.length > 0` for the same reason as the check
  // above, and this is the whole point of it living HERE rather than at the CLI
  // boundary: with no `files` rows there is nothing that could self-compare, so
  // an identical pair proves nothing and hides nothing. Refusing it at the CLI
  // made a file-less migration exit(1) having validated not one table.
  //
  // Reported as a file mismatch rather than thrown or exited, so the caller
  // gets the same machine-readable verdict as every other file finding and the
  // TABLE results still get computed and printed.
  if (fileStorageData.length > 0 && isSameStorageRoot(sourceFileStoragePath, targetFileStoragePath)) {
    fileMismatches.push({
      file: sourceFileStoragePath,
      reason: 'source and target file storage paths resolve to the same directory — '
        + 'comparing a directory against itself proves nothing about the migration',
    });
  }

  const allTablesPassed = tableResults.every((r) => r.passed);
  const filesPassed = fileMismatches.length === 0;

  return {
    passed: allTablesPassed && filesPassed,
    tableResults,
    fileResults: {
      passed: filesPassed,
      mismatches: fileMismatches,
      skipped: fileSkips,
    },
  };
}

// ─── CLI entry point ──────────────────────────────

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const getArg = (name: string): string | undefined => {
    const idx = args.indexOf(`--${name}`);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  const sourceDatabaseUrl = getArg('source-url');
  const targetDatabaseUrl = getArg('target-url');
  const usersArg = getArg('users');
  const sourceFileStoragePath = resolveSourceStorageRoot(getArg('source-file-path'));
  const targetFileStoragePath = getArg('target-file-path') || './uploads';

  if (!sourceDatabaseUrl || !targetDatabaseUrl || !usersArg) {
    console.error('Usage: tenant-validate.ts --source-url ... --target-url ... --users user1,user2');
    process.exit(1);
  }

  const userIds = usersArg.split(',').map((s) => s.trim()).filter(Boolean);
  validateIds(userIds, 'user ID');

  // NO SELF-COMPARISON GUARD HERE. It used to live at this boundary, where it
  // ran unconditionally and BEFORE any database work: a migration scope with no
  // `files` rows, validated with neither path flag, exited(1) with both roots
  // defaulted to `./uploads` having checked not one table — while `validateData`
  // deliberately passes a zero-file population. The guard now sits beside the
  // readable-directory check in `validateData`, gated on the same
  // `fileStorageData.length > 0` condition, and reports as a file mismatch.
  console.log('Validating migration integrity...');

  const result = await runValidation({
    sourceDatabaseUrl,
    targetDatabaseUrl,
    userIds,
    sourceFileStoragePath,
    targetFileStoragePath,
  });

  console.log('\nValidation results:');
  for (const tr of result.tableResults) {
    const status = tr.passed ? 'PASS' : 'FAIL';
    console.log(`  [${status}] ${tr.table}: source=${tr.sourceCount}, target=${tr.targetCount}`);
    if (tr.missingIds.length > 0) {
      console.log(`    Missing IDs: ${tr.missingIds.join(', ')}`);
    }
    if (tr.extraIds.length > 0) {
      console.log(`    Extra IDs: ${tr.extraIds.join(', ')}`);
    }
  }

  if (result.fileResults.mismatches.length > 0) {
    console.log('\n  File mismatches:');
    for (const m of result.fileResults.mismatches) {
      console.log(`    ${m.file}: ${m.reason}`);
    }
  }

  // Printed even on a PASS: "0 mismatches" over 400 skipped blobs is not the
  // same result as "0 mismatches" over 400 compared ones, and the operator is
  // the only one who can tell which they meant.
  if (result.fileResults.skipped.length > 0) {
    console.log(`\n  Files not compared (${result.fileResults.skipped.length}):`);
    for (const m of result.fileResults.skipped) {
      console.log(`    ${m.file}: ${m.reason}`);
    }
  }

  if (result.passed) {
    console.log('\nMigration validated successfully');
  } else {
    console.error('\nValidation FAILED - see details above');
    process.exit(1);
  }
}

const isDirectExecution = process.argv[1]?.endsWith('tenant-validate.ts');
if (isDirectExecution) {
  main().catch((err) => {
    console.error('Validation failed:', err);
    process.exit(1);
  });
}
