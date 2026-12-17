/**
 * dashboard-and-reports skill body — Building path: a dashboard, tracker or
 * recurring report kept current. A CANVAS can't fetch, so every dashboard is
 * a snapshot a scheduled agent run regenerates from SHEET data.
 */
export const DASHBOARD_AND_REPORTS_SKILL_BODY = `# Dashboards and reports

A PageSpace dashboard is a snapshot that a scheduled agent run keeps fresh. A CANVAS can't fetch live data, so the data is brought to the page.

## Recipe

1. **Data lives in a SHEET:** one row per record, a header row, formulas for totals and rates. Read it with \`read_sheet\`, write it with \`edit_sheet_cells\` (load_skill("spreadsheets")).
2. **Pick the source route.** Public pages: \`web_fetch\` or \`web_search\`. An API: \`http_request\` with an account from \`list_accounts\`. Scraping or heavy analysis: a sandbox script (load_skill("code-your-own-tools")). Uploaded files: \`read_page\` on the FILE page.
3. **Build the view.** A dashboard is a CANVAS with the numbers and charts drawn inline (SVG or canvas JS, no chart library from a CDN). A written report is a DOCUMENT. Show a "last updated" time on either.
4. **Write the refresh procedure on a page:** the sources, the sheet ranges to update, the page to rewrite, and how to check the result. A scheduled run starts cold, so the page has to be self-contained.
5. **Schedule it** with \`create_workflow\`: a cron no more often than every 5 minutes, and an agentTrigger with the agentPageId of an agent in the same drive and instructionPageId set to that procedure page. Other triggers (page changes, due dates): load_skill("automation-scheduling").
6. **Run it once now** yourself, read the page back, and show the user the page and the schedule.

## Gaps

- Every run is an agent run with model cost: pick the slowest schedule that is still useful.
- A published canvas is a copy taken at publish time, so the public site only changes when the user clicks republish. The in-app page is always current.
- To push a report out, use \`notify_user\`, \`send_channel_message\`, or \`http_request\` through an email account (sends need the user's approval).
`;
