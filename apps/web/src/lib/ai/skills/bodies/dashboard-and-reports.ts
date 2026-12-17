/**
 * dashboard-and-reports skill body — Building path: a dashboard, tracker or
 * recurring report kept current. A CANVAS can't fetch, so every dashboard is
 * a snapshot a scheduled agent run regenerates from SHEET data.
 */
export const DASHBOARD_AND_REPORTS_SKILL_BODY = `# Dashboards and reports

A CANVAS cannot fetch: no \`fetch()\`, no API calls, no CDN scripts. So a dashboard is a snapshot with its numbers written into the HTML, and a scheduled agent run regenerates that HTML with fresh numbers.

## Recipe

1. **Data lives in a SHEET:** one row per record, a header row, formulas for totals and rates. Read it with \`read_sheet\`, write it with \`edit_sheet_cells\` (load_skill("spreadsheets")).
2. **Pick the source route.** Public pages: \`web_fetch\` or \`web_search\`. An API: \`http_request\` with an account from \`list_accounts\`. Scraping or heavy analysis: a sandbox script (load_skill("code-your-own-tools")). Uploaded files: \`read_page\` on the FILE page.
3. **Write the view with the data in it**, straight after fetching: one CANVAS write holding the numbers and charts inline (SVG or canvas JS with the values as literals) and a "last updated" time. A written report is a DOCUMENT.
4. **Schedule the regeneration** with \`create_workflow\`: a cron no more often than every 5 minutes, and an agentTrigger with the agentPageId of an agent in the same drive and a prompt that is the whole procedure (sources, sheet ranges, the page to rewrite, how to check it), since a scheduled run starts cold. A long procedure goes on a page, passed as instructionPageId. Other triggers: load_skill("automation-scheduling").
5. **Read the page back** and show the user the page and the schedule.

## Gaps

- Every run is an agent run with model cost: pick the slowest schedule that is still useful.
- A published canvas is a copy taken at publish time, so the public site only changes when the user clicks republish. The in-app page is always current.
- To push a report out, use \`notify_user\`, \`send_channel_message\`, or \`http_request\` through an email account (sends need the user's approval).
`;
