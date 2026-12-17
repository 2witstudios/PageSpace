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
2. **Write the smallest script that does the real job.** Bring drive files in with \`copy_content\` (uploads arrive as real bytes).
3. **Test it on real input from this task.** Check the output is what the user wanted; exit code 0 proves nothing.
4. **Save it.** \`create_page\` a CODE page titled with the file extension, \`copy_content\` the script into it, and note how to run it on the page. A repeatable procedure becomes a command with \`create_command\` (load_skill("skill-authoring")). Ask before saving anything the user didn't ask for.
5. **Report** what you built, the evidence, and where it lives.

## What persists

\`/workspace\` lasts for this conversation's workspace. A new conversation or a scheduled run usually starts empty, so check with \`ls -la /workspace\` first. Pages, repos and persistent environments outlive it; restore a saved tool by copying its CODE page back to a file.

## Long jobs

One \`bash\` call stops at 120 s (200 s with timeoutMs). Run installs, builds, scrapers and servers in a shell (\`spawn_shell\`, \`send_shell\`, \`read_shell\`) or as a nohup job whose log you poll. Details: load_skill("sandbox-environment"); for the user's machine, load_skill("local-computer").

## Authenticated calls

Scripts get no credentials. Call the API with \`http_request\` and an account id from \`list_accounts\` (the account adds the key), then give the response to your script as a file. GitHub goes through the git_*/gh_* tools, never bash. Never paste a key into a script or a page.
`;
