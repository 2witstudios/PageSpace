/**
 * code-your-own-tools skill body — the single most important PageSpace skill:
 * with an environment (a cloud sandbox or the user's own computer) an agent
 * can write, test and save its own tool. Absorbs build-what-you-lack and the
 * core of sandbox-environment / local-computer, which stay as deeper
 * references. Every tool and parameter named here is checked against the
 * real schemas by skill-bodies.test.ts and compute-skill-bodies.test.ts.
 */
export const CODE_YOUR_OWN_TOOLS_SKILL_BODY = `# Code your own tools

No tool does the job? Write one. \`bash\`, \`readFile\`, \`writeFile\` and \`editFile\` run on a real Linux machine: this conversation's cloud sandbox, or the user's computer when \`list_environments\` shows a "local" row (pass its id as environmentId).

## The loop

1. **Confirm it is missing.** load_skill("tool-calling") covers the reach check. Code won't fix a permission, limit or approval.
2. **Write the smallest script that does the real job.** Bring drive files in with \`copy_content\`.
3. **Test it on real input from this task.** Exit code 0 proves nothing; check the output.
4. **Save it.** \`copy_content\` the script into a CODE page titled with its extension. With \`create_tool\`, make it a tool from that page with a typed input schema (\`tool__<name>\`, callable from the next message); without it, note on the page how to run it. A procedure around it is a \`create_command\`. Ask before saving anything the user didn't ask for.
5. **Report** what you built, the evidence, and where it lives.

A saved tool runs a snapshot of its page: after a fix, update the page, then \`update_tool\` (republish: true).

## What persists

\`/workspace\` lasts for this conversation's workspace; a new conversation or a scheduled run usually starts empty. Call a saved \`tool__\` name, or copy the CODE page back to a file.

## Long jobs

One \`bash\` call stops at 120 s (200 s with timeoutMs). Run long work in a shell (\`spawn_shell\`, \`send_shell\`, \`read_shell\`). Details: load_skill("sandbox-environment"); for the user's machine, load_skill("local-computer").

## Authenticated calls

Never paste a key into a script or page. List account ids from \`list_accounts\` in \`bash\`'s accounts (a saved tool: \`create_tool\`'s accounts); scripts POST \`http_request\` JSON to \`$PAGESPACE_ACCOUNTS_URL\`. Refused (shared drive, local computer)? Use \`http_request\`; pass the response in as a file. GitHub: git_*/gh_* tools, never bash.
`;
