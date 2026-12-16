/**
 * deferred-tool-calling skill body — the mechanics of tool_search /
 * execute_tool and recovering from tool-call errors. Keep in sync with
 * tools/execute-tool.ts and tools/tool-search-tool.ts.
 */
export const DEFERRED_TOOL_CALLING_SKILL_BODY = `# Calling tools correctly

Most failed tool calls are parameter-shape mistakes, not broken tools. This is the procedure that avoids them.

## Direct and deferred tools

- **Direct**: a tool in your tool list. Call it by name with its own fields.
- **Deferred**: a tool named under NON-CORE TOOLS. Run it through \`execute_tool\` with exactly this envelope:

\`\`\`json
{ "tool_name": "create_task", "parameters": { "pageId": "…", "title": "…" } }
\`\`\`

"tool_name" sits at the top level; "parameters" is an object holding the tool's own fields. Never put "tool_name" inside "parameters", and never put the tool's fields beside "tool_name".

If \`execute_tool\` is not in your tool list, every tool you hold is direct — the rules below about exact names and errors still apply.

## Before the first call

1. Load the schema: \`tool_search("select:create_task,update_task")\` — batch every name you are about to use in one call.
2. Read the required fields and copy their names **verbatim**. Never guess. Names differ between tools that look alike: \`restore_page\` and \`trash_page\` take \`id\`, while \`move_page\` takes \`pageId\`; \`rename_page\` wants \`currentTitle\` plus \`title\`. Many page tools also require a display \`title\` field.
3. To discover a tool you don't know the name of: \`tool_search("calendar")\` — a keyword, not "select:".
4. \`tool_search\` and \`load_skill\` are direct tools. Never route tool_search (or load_skill) through execute_tool.

## Building the parameters

- Never send execute_tool without "tool_name", and never send empty "parameters" to a tool with required fields. An empty object is right only for tools whose schema has no fields, such as \`list_drives\` and \`list_accounts\`.
- Unrecognised optional keys are **dropped silently**, not rejected. A filter or limit you invented is ignored and the result comes back unfiltered. Check the schema whenever the result has to be narrowed.
- Ids come from tool results, never from memory or invention. Copy them exactly.
- A huge payload can be cut off mid-call. Keep each call small: split long writes, and move existing content with \`copy_content\` instead of retyping it.

## When a call fails

| Error says | Means | Do |
|---|---|---|
| Invalid parameters (the schema is attached) | Your payload | Fix only the key the error names, resend. No tool_search needed. |
| Unknown tool, with suggestions | A typo | Use one of the suggested names exactly. |
| The call "did not carry" tool_name | Cut off or omitted | Resend with "tool_name" set; if you had set it, send fewer items per call. |
| Not permitted for this agent | The owner turned it off | Stop retrying. Tell the user which tool to enable, or use another route. |
| Plan, quota or session limit; retryAfter | Temporary or plan-bound | Wait or route around it. It does not mean the tool is missing. |
| Timeout | Too long for a blocking call | Split the work, or run it in the background and poll. |

**Two identical failures = change approach.** A third identical call fails the same way. Re-read the schema, re-read the current state, try a different tool or a smaller step. Don't blame "a harness bug" until you have compared your payload with the schema field by field.

## Quick check before every deferred call

- [ ] Schema loaded this conversation with "select:"
- [ ] "tool_name" at the top level, fields inside "parameters"
- [ ] Every required field present, names copied from the schema
- [ ] Ids copied from tool results
`;
