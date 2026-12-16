/**
 * safe-page-editing skill body — cross-cutting rules for writing pages
 * without duplicating, scrambling or clobbering them. The per-format depth
 * lives in writing-documents / spreadsheets / canvas-websites.
 */
export const SAFE_PAGE_EDITING_SKILL_BODY = `# Safe page editing

Page edits go wrong in a few predictable ways: stale line numbers, parallel writes, writing without reading, duplicate pages, and ids in the wrong field. This is the procedure that avoids them. For format depth: load_skill("writing-documents") for documents, load_skill("spreadsheets") for sheets, load_skill("canvas-websites") for CANVAS pages.

## Before creating a page

1. \`list_pages\` the destination (its parentId). If a page with that title already exists, edit it instead of creating a twin.
2. Create once. If \`create_page\` returned a result, the page exists. Don't call it again because you're unsure; \`list_pages\` to check.
3. \`create_page\` takes no content. Create it, \`read_page\` it, then write with \`replace_lines\` or \`copy_content\`.
4. **Ids go in the right field.** driveId is a drive (from \`list_drives\`); parentId and pageId are pages. Never pass a page id as driveId.
5. To duplicate a page: \`create_page\`, then \`copy_content\` from the original into it. Never retype.

## Editing

1. **Read first, freshly.** Never edit from memory of an earlier read. Note \`totalLines\`.
2. **One page, one write at a time.** Never send two writes to the same page in parallel; they race and one clobbers the other. Sequence them.
3. **Re-read before every line-based edit.** Each insert or resize shifts every line below it.
4. **\`replace_lines\`: always pass \`endLine\`** (it defaults to startLine, which replaces a single line) **and \`expectedTotalLines\`** from your last read, so a stale edit is refused instead of applied to lines you haven't seen.
5. **Adding, not changing?** Use \`insert_content\` with a unique anchor, and check \`inserted\` in the result.
6. **HTML documents and CANVAS: replace whole elements.** Cover a block from its opening tag to its closing tag, never a partial range inside it. For a large CANVAS rewrite, replace lines 1 to totalLines in one call with \`expectedTotalLines\`. Stale ranges on HTML are how pages end up duplicated or scrambled.
7. **Content that already exists elsewhere** (another page, a sandbox file): \`copy_content\`, not retyping.
8. **Read the edited range back** before you report it done.

## When an edit is refused

| Error | Do |
|---|---|
| "Document changed since it was read" | Re-read, recompute the range, retry once. |
| "Invalid line range … Document has N lines" | Your numbers are stale: re-read. |
| \`inserted: false\` | The anchor wasn't found: re-read and pick a distinctive anchor. |
| Sheet / FILE refusal | Wrong tool: \`edit_sheet_cells\` for sheets; FILE pages are read-only uploads. |

Never retry the same line numbers after a refusal.

## Right tool for the page type

- DOCUMENT, CODE, CANVAS: \`replace_lines\`, \`insert_content\`, \`copy_content\`.
- SHEET: \`edit_sheet_cells\` (A1 addresses), \`format_sheet\`.
- TASK_LIST: \`create_task\`, \`update_task\`; never line edits.
- CHANNEL: \`send_channel_message\`.
- FILE: read-only.

## Moving, renaming, trashing

- \`move_page\` moves a live page (with its children). A trashed page must come back first: \`list_trash\`, then \`restore_page\`.
- \`rename_page\` changes a title.
- \`trash_page\` is reversible, but it trashes the children too unless you pass withChildren: false. Say what you trashed.
`;
