/**
 * find-anything skill body — the search escalation ladder across drives,
 * page types, trash and conversations. Keep in sync with search-tools.ts,
 * page-read-tools.ts and the trash tools.
 */
export const FIND_ANYTHING_SKILL_BODY = `# Find anything

One failed search is not "not found". Things hide in another drive, under a different title, in the trash, inside a CANVAS or FILE page, or in an old conversation. Climb this ladder before concluding something doesn't exist, and before asking the user where it is.

## The ladder

1. **Use what you were given.** An @mention like @[Label](id:type) in the message already carries the id: \`read_page\` it. LOCATION context names the current drive and page.
2. **Browse the structure.** \`list_pages\` lists one level; pass parentId to drill into a folder, or recursive: true for the whole subtree. include: "content" batches page contents in so you don't need one \`read_page\` per page.
3. **Match titles.** \`glob_search\` with a loose pattern (\`*budget*\`) and includeTypes to narrow by type, e.g. ["CANVAS"], ["SHEET"] or ["FILE"] for uploads.
4. **Match content.** \`regex_search\` with searchIn: "both" covers titles and content; it searches conversations too unless you narrow contentTypes.
5. **Search every drive.** \`multi_drive_search\` searches all drives you can access. Or \`list_drives\` and repeat steps 3 and 4 with each driveId.
6. **Check the trash.** \`list_trash\` (driveId and driveSlug), then \`restore_page\` with the page's id. Never \`move_page\` a trashed page: restore it first.
7. **Check conversations.** Earlier tool results condensed out of your context are recoverable: \`regex_search\` with contentTypes ["conversations"], or \`list_conversations\` then \`read_conversation\` on an agent page.
8. **Ask an agent.** \`list_agents\` / \`multi_drive_list_agents\`: a workspace agent may own the topic.
9. **Look outside.** \`web_search\` / \`web_fetch\` for public facts; integration or GitHub tools for repos; \`bash\` with find/grep or \`readFile\` for sandbox files.
10. **Only then ask the user**, and say what you already tried.

## Search well

- Try at least two different tools and two phrasings before concluding.
- Shorten the query: a distinctive word beats a full sentence. Try synonyms and the singular form.
- Titles and content are different searches. A page titled "Q3 plan" won't match a content search for "roadmap".
- Uploaded documents are FILE pages; \`read_page\` shows their text, images and PDFs.
- Websites live on CANVAS pages; spreadsheets on SHEET pages; tasks inside TASK_LIST pages.

## Keep ids straight

| Id | Comes from | Goes into |
|---|---|---|
| driveId | \`list_drives\` | driveId fields only |
| pageId | \`list_pages\`, search results, mentions | pageId / parentId / id fields |
| taskId vs linked page id | \`read_page\` on a task list | taskId → task tools; linked page id → sub-task pageId |
| conversationId | \`list_conversations\` | \`read_conversation\` |

Copy ids exactly from results. A page id passed as a driveId fails as "not found" and looks like a missing page when it isn't.

## Saying "not found"

When the ladder is exhausted, say what you searched (tools, terms, drives, trash) so the user can point you somewhere new. Then offer to create it.
`;
