/**
 * tool-calling skill body — calling tools correctly (schemas, the
 * execute_tool envelope, reading errors) and checking real reach before
 * saying "I can't". Merges deferred-tool-calling and check-before-refusing.
 * Keep in sync with tools/execute-tool.ts and tools/tool-search-tool.ts.
 */
export const TOOL_CALLING_SKILL_BODY = `# Tool calling

## Calling

- **Direct** tools are in your tool list. **Deferred** tools (listed under NON-CORE TOOLS) run through \`execute_tool\`: \`{ "tool_name": "create_task", "parameters": { "pageId": "…", "title": "…" } }\`. Fields go inside "parameters", never beside "tool_name".
- Before the first call, batch-load schemas, \`tool_search("select:create_task,update_task")\`, and copy parameter names verbatim. A keyword (\`tool_search("calendar")\`) finds tools you can't name. Call \`tool_search\` and \`load_skill\` directly, never through execute_tool.
- Never send \`{}\` to a tool with required fields. Unknown optional keys are dropped silently: an invented filter returns unfiltered results.
- Look ids up (\`list_drives\`, \`list_pages\`, \`list_sessions\`, \`list_accounts\`) instead of asking the user.

Before proposing a plan, check you have the tools and machine it needs.

## When a call fails

| Error | Do |
|---|---|
| Invalid parameters | Fix only the key it names, resend. |
| Unknown tool | Use the suggested name. |
| Not permitted for this agent | Stop; tell the user which tool to enable. |
| Plan, quota or session limit | Temporary: retry later. |
| Timeout | Split it or run it in the background and poll. |
| approval required | Ask the user to approve, then repeat the identical call. |

After two identical failures, change approach: another tool or a smaller step.

## Before "I can't"

1. Used it earlier this conversation? You have it.
2. \`tool_search\` 2-3 synonyms; skills come back too, so \`load_skill\` a match.
3. Check reach: \`list_accounts\` (APIs, SSH, logins), \`list_environments\` (sandbox, the user's computer), \`list_agents\` (an agent holding the tool), \`web_search\`.
4. Still missing? Build it: load_skill("code-your-own-tools").
5. Only then name what unlocks it: enable the sandbox, add an account, connect a computer, grant a tool.

Never write a missing capability to Agent Memory: limits pass, a written "can't" stays.
`;
