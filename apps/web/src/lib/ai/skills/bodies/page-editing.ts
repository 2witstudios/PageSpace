/**
 * page-editing skill body — creating, editing and moving pages without
 * duplicating, scrambling or clobbering them. Replaces safe-page-editing.
 * Format depth lives in writing-documents / spreadsheets / canvas-websites.
 */
export const PAGE_EDITING_SKILL_BODY = `# Page editing

## Create

1. \`list_pages\` the destination first. If a page with that title exists, edit it instead of making a twin.
2. Call \`create_page\` once (it takes no content), then write with \`replace_lines\` or \`copy_content\`. Never create twice.
3. driveId is a drive from \`list_drives\`; parentId and pageId are pages. Never pass one as the other.
4. Duplicate a page with \`create_page\` plus \`copy_content\`, never by retyping.

## Edit

1. \`read_page\` fresh before each edit and note totalLines. Never edit from memory of an earlier read.
2. One write per page at a time: parallel writes to one page clobber each other.
3. \`replace_lines\`: always pass endLine and expectedTotalLines from your last read. Every insert shifts the lines below it, so re-read before the next edit.
4. Adding rather than changing? \`insert_content\` with a distinctive anchor, and check \`inserted\` in the result.
5. HTML documents and CANVAS: replace whole elements, opening tag to closing tag. For a large rewrite, replace lines 1 to totalLines in one call.
6. Content that already exists elsewhere moves with \`copy_content\`.

## Refusals

"Document changed since it was read" or "Invalid line range": re-read, recompute the range, retry once. Never reuse the old numbers.

## Right tool per page type

DOCUMENT, CODE, CANVAS: the line tools. SHEET: \`edit_sheet_cells\` (load_skill("spreadsheets")). TASK_LIST: \`create_task\` and \`update_task\`. CHANNEL: \`send_channel_message\`. FILE: read-only upload. Document depth: load_skill("writing-documents").

## Reorganize: move, never re-create

\`list_pages\` once and plan every move from it. Existing pages move with \`move_page\` (children come along). Create only the folders the list lacks, once each, and use the returned id: no relisting, no second create. "Archive it" means a move into an existing archive folder, else \`trash_page\` (restorable). \`rename_page\` changes a title; a trashed page needs \`restore_page\` before it can move.
`;
