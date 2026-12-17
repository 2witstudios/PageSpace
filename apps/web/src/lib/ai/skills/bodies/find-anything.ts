/**
 * find-anything skill body — the search escalation ladder across drives,
 * page types, trash and conversations. Keep in sync with search-tools.ts,
 * page-read-tools.ts and the trash tools.
 */
export const FIND_ANYTHING_SKILL_BODY = `# Find anything

One failed search is not "not found". Things hide in another drive, under another title, in the trash, inside a CANVAS or FILE page, or in an old conversation. Climb this ladder and stop when you find it.

## The ladder

1. **What you were given.** An @mention like @[Label](id:type) already carries the id. LOCATION names the current drive and page.
2. **Structure.** \`list_pages\` with parentId to drill into a folder, recursive: true for a whole subtree, include: ["content"] to batch contents.
3. **Titles.** \`glob_search\` with a loose pattern (\`*budget*\`) and includeTypes, e.g. ["CANVAS"], ["SHEET"] or ["FILE"] for uploads.
4. **Content.** \`regex_search\` with searchIn: "both".
5. **Every drive.** \`multi_drive_search\`, or \`list_drives\` and repeat steps 3 and 4 per drive.
6. **Trash.** \`list_trash\`, then \`restore_page\` with the page's id.
7. **Old conversations.** \`regex_search\` with contentTypes ["conversations"], or \`list_conversations\` then \`read_conversation\`.
8. **Other agents.** \`multi_drive_list_agents\`: a workspace agent may own the topic.
9. **Outside.** \`web_search\` and \`web_fetch\`; find or grep in \`bash\` for sandbox files.
10. **Only then ask the user**, saying what you already tried.

## Search well

- Try two tools and two phrasings before concluding. A distinctive word beats a sentence; try synonyms and the singular.
- Titles and content are separate searches: "Q3 plan" won't match a content search for "roadmap".
- Uploads are FILE pages, websites are CANVAS, spreadsheets are SHEET, and tasks live inside TASK_LIST pages.
- A page id passed as a driveId fails as "not found" and looks like a missing page.

When the ladder runs out, list what you searched (tools, terms, drives, trash) so the user can point you somewhere new. Offer to create it only then: a page you found is moved or edited, never re-made.
`;
