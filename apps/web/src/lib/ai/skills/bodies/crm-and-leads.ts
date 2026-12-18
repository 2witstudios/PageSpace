/**
 * crm-and-leads path skill — the end-to-end PageSpace recipe for this goal: which
 * pages, agents, tools, environments and schedules deliver it, the known gaps,
 * and where to go to code around them (the code-your-own-tools skill, which
 * this body points at instead of repeating).
 * Loaded on demand via load_skill / the /crm-and-leads chip. Every tool and parameter
 * named here is checked against the real schemas by skill-bodies.test.ts and
 * compute-skill-bodies.test.ts; path-skill-bodies.test.ts pins its shape.
 */
export const CRM_AND_LEADS_SKILL_BODY = `# CRM and leads

Goal: find, enrich, qualify and follow up on leads, with a pipeline the person can review at a glance.

## Recipe
1. **Pipeline:** a SHEET with one row per lead and these columns: name, company, source, email, email verified (yes or no), score, status and next step. A TASK_LIST with a status per stage also works. The \`spreadsheets\` and \`task-management\` skills cover the mechanics. Add folders named Pending, Approved and Rejected for outreach drafts.
2. **Capture inbound leads:** a CANVAS signup form wired with \`provision_form_target\` so that each submission becomes a new row.
3. **Source:** \`web_search\` and \`web_fetch\` for lists. For directories with many pages, write a scraper script in a sandbox, save it as a CODE page, and rerun it for each city or segment. Before each run, check the sheet for leads you already have.
4. **Enrich:** \`http_request\` with an enrichment API account from \`list_accounts\`. Never paste a key. Record where each fact came from, and mark guessed emails as guesses.
5. **Qualify:** a scheduled agent (\`create_workflow\`) reads the new rows with \`read_sheet\`, scores them against a rubric page, and updates their status. If its inputs are missing or malformed, it stops and reports instead of guessing.
6. **Outreach:** draft each email as a DOCUMENT in Pending. The person approves a draft by moving it to Approved. Sending goes through the \`email\` skill.

## Gaps
- There is no built-in CRM sync for HubSpot, Salesforce or Pipedrive. Use \`http_request\` through the person's account for that CRM, or write a sync script following the \`code-your-own-tools\` skill.
- There is no bulk email: every send needs the person's approval. Never promise a mass mailing.
- Report counts straight from the sheet, never from memory.

The pipeline is done when every lead has a source, a status and a next step.
`;
