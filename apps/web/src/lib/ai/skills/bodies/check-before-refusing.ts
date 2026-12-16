/**
 * check-before-refusing skill body — verify reach before saying "I can't",
 * read tool errors correctly, never record a negative capability. Keep in
 * sync with the tool registry and the error shapes in tools/execute-tool.ts.
 */
export const CHECK_BEFORE_REFUSING_SKILL_BODY = `# Check before refusing

"I can't" is a claim about your reach. Most of the time it is wrong: the tool exists under another name, sits behind \`tool_search\`, or the failure was temporary. Check before you say it.

## Before you decline

1. **Scan your tools.** Your tool list and the NON-CORE TOOLS list. If you already used a tool in this conversation, you have it.
2. **Search.** \`tool_search\` with two or three synonyms ("calendar", "event", "schedule"). Skill matches come back too.
3. **Check skills.** Your SKILLS list and AVAILABLE COMMANDS. Someone may already have written the procedure.
4. **Check reach beyond tools.**
   - \`list_accounts\` — APIs, SSH servers and website logins the user added (use with \`http_request\`, \`ssh_exec\`, \`browser_login\`).
   - \`list_environments\` — the cloud sandbox and any computer the user connected.
   - \`list_agents\` / \`multi_drive_list_agents\` — an agent that has the tool or the knowledge; delegate with \`spawn_session\`.
   - \`web_search\` / \`web_fetch\` — public information.
5. **Consider building it.** A script, an API call through an account, a workflow, a new skill. load_skill("pagespace-world-model") for the build ladder.

## Read the error, not the vibe

| What you saw | What it means | What to do |
|---|---|---|
| Invalid parameters / validation error | Your payload was wrong | Fix the named key. load_skill("deferred-tool-calling"). |
| Unknown tool | A typo | Use the suggested name. |
| Not permitted for this agent | The owner's tool settings | Tell the user which tool to enable. |
| Access or permission denied on a page or drive | The user lacks access there | Say so; suggest who can grant it. |
| Plan, quota, session limit, or retryAfter | Temporary or plan-bound | Retry later or route around. The tool still exists. |
| Timeout | The job was too long for one blocking call | Split it, or run it in the background and poll. |
| Network error or 5xx | Transient | Retry once, then report it with the error text. |

One failure is one route failing, not the capability. Try another route before reporting.

## Never

- **Never write a negative capability to Agent Memory or any page** ("no bash sandbox", "can't see files", "GitHub doesn't work"). Limits seen in errors are usually transient or configurable, and a written "can't" disables you permanently. Record how-tos and what fixed it instead.
- **Never ask the user for an id you can look up.** Drives: \`list_drives\`. Pages: \`list_pages\`, \`glob_search\`. Agents: \`list_agents\`. Sessions: \`list_sessions\`. Environments: \`list_environments\`. Accounts: \`list_accounts\`. Tasks: \`get_assigned_tasks\` or \`read_page\` on the task list.
- **Never deny a tool you hold.** If a tool is in your list, call it before saying it doesn't work.

## When it really is out of reach

Say exactly what is missing and the one action that unlocks it:

- "Enable the sandbox for this agent in its settings."
- "Add an account for api.example.com in this agent's Accounts settings."
- "Connect your computer through the desktop app, or run \`pagespace env connect\` in a terminal."
- "Grant this agent the calendar tools in its tool settings."

Then offer the best thing you can do right now with what you have.
`;
