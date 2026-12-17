/**
 * knowledge-base-upkeep path skill — the end-to-end PageSpace recipe for this goal: which
 * pages, agents, tools, environments and schedules deliver it, the known gaps,
 * and where to go to code around them (the code-your-own-tools skill, which
 * this body points at instead of repeating).
 * Loaded on demand via load_skill / the /knowledge-base-upkeep chip. Every tool and parameter
 * named here is checked against the real schemas by skill-bodies.test.ts and
 * compute-skill-bodies.test.ts; path-skill-bodies.test.ts pins its shape.
 */
export const KNOWLEDGE_BASE_UPKEEP_SKILL_BODY = `# Knowledge base upkeep

Goal: a drive where it is obvious where everything is, nothing is stale or duplicated, and every agent knows the layout.

## Recipe
1. **Survey:** \`list_pages({ driveId: "<drive id>", recursive: true })\` shows the tree. \`get_activity\` shows what changed recently. \`glob_search\` and \`regex_search\` find duplicate titles, empty pages and outdated dates or versions. When docs describe code, check the source (the repo, through the git tools or \`int__github__get_repo_content\`), not other docs.
2. **Propose:** write the target outline: folders, moves, merges, archives and renames. Ask the person to confirm before you move pages in bulk or trash anything.
3. **Restructure:** make changes one page at a time with \`move_page\` and \`rename_page\`. To merge duplicates, \`copy_content\` the unique parts into the page you keep, read it back, then \`trash_page\` the copy. Never trash a page you haven't read.
4. **Index:** make an index DOCUMENT that links every section, set it with \`set_home_page\`, and record the layout and naming conventions with \`update_drive_context\` so every agent in the drive starts out knowing them.
5. **Keep it fresh:** a \`watch\` on the main folders files and summarizes new pages as they arrive. A weekly \`create_workflow\` reruns the survey and reports drift, such as stale pages, orphans and new duplicates.

## Gaps
- There is no link checker or bulk-refactor tool. For hundreds of pages, \`list_pages\` with \`include: "content"\` in batches, analyse them in a sandbox script, then apply the edits. See the \`code-your-own-tools\` skill.
- Docs are not synced from a repo automatically. Schedule a workflow that compares the two.
- If a search misses, use the \`find-anything\` skill before you conclude a page is gone.

The work is done when the index matches the tree, the drive context describes the layout, and the person has approved every deletion.
`;
