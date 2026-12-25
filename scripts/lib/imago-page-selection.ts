/**
 * WHICH IMAGO PAGES A TENANT BUNDLE CARRIES: the exporter's rule, in one place so `tenant-validate` asks exactly the
 * question the export answered.
 *
 * A person's chats travel with their owner, and a page chat opens through its page. The built-in Imago page sits in
 * the person's Home drive, which a bundle does not otherwise carry: its drives come from `drive_members`, and a Home
 * drive has no member row. So the page travels when its owner is a requested user with a chat on it, together with
 * the two rows it needs: the Home drive it is in, and its `user_builtin_agents` pointer. Without the pointer the
 * tenant would make a second Imago page at the next sign-in, and the chats would sit on one nothing names.
 *
 * WHY THE EXPORT CARRIES THE PAGE, and the import does not move the chats to the owner's Imago page there: a fresh
 * tenant has none. The first sign-in makes it, after the import. Every id here stays the same, so nothing that names
 * the page has to be rewritten, and importing a bundle twice is still a no-op.
 *
 * NOTHING ELSE of Home travels: not its other pages, files, tags or sessions, and no chat another person may have on
 * the page. The exporter keeps selecting those by the member drives alone.
 *
 * If the tenant already holds another Home drive for the person, the drive's row is skipped and the page's foreign
 * key stops the import with nothing written.
 */

/** An id list already rendered for SQL (`toSqlInList`). */
type SqlInList = string;

/** `id` and `driveId` of each Imago page in its owner's Home that holds a chat of its owner, for the requested users. */
export function homeImagoPagesQuery(requestedUserIn: SqlInList): string {
  return `SELECT p.id, p."driveId" FROM user_builtin_agents a`
    + ` JOIN pages p ON p.id = a."pageId"`
    + ` JOIN drives d ON d.id = p."driveId" AND d.kind = 'HOME' AND d."ownerId" = a."userId"`
    + ` WHERE a."userId" IN (${requestedUserIn}) AND a.key = 'imago'`
    + ` AND EXISTS (SELECT 1 FROM conversations c WHERE c."userId" = a."userId"`
    + ` AND ((c.type = 'page' AND c."contextId" = p.id) OR (c.type = 'client' AND c."agentPageId" = p.id)))`;
}

/** The pages a bundle carries: every page of a member drive, and the Imago pages above. */
export function pageSelectionWhere(memberDriveIn: SqlInList, homeImagoPageIn: SqlInList): string {
  return `"driveId" IN (${memberDriveIn}) OR id IN (${homeImagoPageIn})`;
}

/**
 * The favorites a bundle carries: a requested user's, when the page or drive it names travels. A favorite names exactly
 * one of a page, a drive and a direct message, and direct messages never travel.
 */
export function favoriteSelectionWhere(requestedUserIn: SqlInList, carriedPageIn: SqlInList, carriedDriveIn: SqlInList): string {
  return `"userId" IN (${requestedUserIn}) AND ("pageId" IN (${carriedPageIn}) OR "driveId" IN (${carriedDriveIn}))`;
}

/** The Imago pointers a bundle carries: a requested user's, when the page it names travels. */
export function imagoPointerSelectionWhere(requestedUserIn: SqlInList, carriedPageIn: SqlInList): string {
  return `"userId" IN (${requestedUserIn}) AND key = 'imago' AND "pageId" IN (${carriedPageIn})`;
}
