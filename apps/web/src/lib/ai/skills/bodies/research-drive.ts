/**
 * research-drive path skill — the end-to-end PageSpace recipe for this goal: which
 * pages, agents, tools, environments and schedules deliver it, the known gaps,
 * and where to go to code around them (the code-your-own-tools skill, which
 * this body points at instead of repeating).
 * Loaded on demand via load_skill / the /research-drive chip. Every tool and parameter
 * named here is checked against the real schemas by skill-bodies.test.ts and
 * compute-skill-bodies.test.ts; path-skill-bodies.test.ts pins its shape.
 */
export const RESEARCH_DRIVE_SKILL_BODY = `# Research drive

Goal: a drive that answers a question with sources, and keeps answering it as things change.

## Recipe
1. **Frame:** a "Brief" DOCUMENT that states the question, the scope, and what a good answer looks like. Add child FOLDERs named Sources, Notes and Reports. First check what the workspace already knows with \`multi_drive_search\`, so you extend existing work instead of duplicating it.
2. **Gather:** \`web_search({ query: "<question> 2026", recencyFilter: "oneMonth", count: 10 })\`, then \`web_fetch\` each result worth reading. Use the browser tools (\`browser_navigate\`, \`browser_read\`) for sites that need clicks or a login, and \`read_page\` for uploaded PDFs (\`pages\` moves through long ones).
3. **Record:** one DOCUMENT per source in Sources, with the URL, the date, the key claims and direct quotes.
4. **Synthesize:** a dated Report DOCUMENT in which every claim cites its source page. Mark disagreements between sources and open questions as such.
5. **Fan out:** a big question can be split into sub-questions, each one a \`spawn_session\` worker. See the \`agent-handoff\` skill.
6. **Keep it current:** a \`create_workflow\` (for example weekly) runs a research agent with these instructions: read the Brief and the latest report, search only for what changed since that date, write a new dated report, and \`notify_user\` if anything material moved.

## Gaps
- There is no crawler or dataset tool. To scrape many pages, parse tables or run statistics, write a script in a sandbox and save it, following the \`code-your-own-tools\` skill.
- Paywalled sources need a website login that the person adds. \`browser_login\` then uses it.
- \`web_fetch\` can't render heavy JavaScript. Use the browser tools for those sites.

The work is done when every claim in the report links to a source page and the Brief says when the next update runs.
`;
