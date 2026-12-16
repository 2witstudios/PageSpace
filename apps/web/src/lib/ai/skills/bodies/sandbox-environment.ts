/**
 * sandbox-environment skill body — code-shipped instructions for the code-execution sandbox: what persists, long jobs via shells or
 * background jobs, paths and timeouts, telling limits apart, and the triage ladder.
 * Loaded on demand via load_skill / the /sandbox-environment chip. Every tool and
 * parameter named here is checked against the real schemas by
 * compute-skill-bodies.test.ts and skill-bodies.test.ts.
 */
export const SANDBOX_ENVIRONMENT_SKILL_BODY = `# Sandbox Environment

You have a real Linux machine. \`bash\` runs shell commands on it, \`readFile\` / \`writeFile\` / \`editFile\` work on its files, and the shell tools give you terminals that keep running between tool calls. With it you can install packages, run scripts and test suites, scrape, convert files, crunch data, build tools you don't have yet, and save them for next time. Assume you can do it. Look for the way before you decide it can't be done.

If these tools are deferred in this conversation (listed by name, not callable directly), load them with \`tool_search\` first, e.g. \`select:bash,spawn_shell,send_shell,read_shell\`, and copy parameter names from the schema it returns.

## What the machine is

- **Where it runs.** Leave out \`environmentId\` and every call runs on this conversation's own machine. Usually that's a cloud sandbox. It can also be a persistent cloud environment, or the person's own computer when the session was started in one. If a SESSION ENVIRONMENT block appears in your context, it says which. On the person's computer, load the \`local-computer\` skill as well.
- **The root is \`/workspace\`.** Shells start there. \`readFile\`, \`writeFile\` and \`editFile\` resolve relative paths from it and refuse anything that escapes it (\`/tmp\`, \`../x\`, home directories). \`cwd: "."\` and \`./file\` are fine. Put everything you want to keep under \`/workspace\`, using either absolute \`/workspace/...\` paths or relative ones.
- **Each \`bash\` call is a fresh process.** \`cd\`, \`export\` and shell variables don't carry over to the next call. Pass \`cwd\` on every call, or chain the steps in one command (\`cd app && bun test\`).
- **The default limit is 120 s, and \`timeoutMs\` raises it to 200 s at most.** Anything longer is killed (exit 137) and reported as a timeout. Don't push installs, builds or test suites past that inside \`bash\`. Use a shell (see Long jobs).

## What persists, and what doesn't

- **The sandbox belongs to the workspace (session), not to one turn.** Files stay between turns of this conversation, and workers in the same workspace share one sandbox. So a worker you spawn into this workspace sees your \`/workspace\`.
- **A new conversation, a new workspace, or a scheduled run usually gets a fresh sandbox**, with \`/workspace\` empty: no clone, no node_modules, no \`.env\`. A **persistent cloud environment** keeps its files between sessions. The person creates one in the sidebar ("New environment").
- **Check before you assume.** Start any multi-step job with \`ls -la /workspace\` (plus \`git -C /workspace/<repo> status\` if you expect a repo). If it's empty, it's a fresh sandbox. That's not an error. Re-create what you need: clone, install, restore config.
- **Durable state belongs somewhere durable.** Scripts and tools you'll want again go in a git repo (push them) or on a PageSpace page (a CODE page holds a script verbatim). Results go to pages, not just to \`/workspace\`. Before risky or long work, write a short resume plan (what you're doing, where the files are, the next step) to a page, so a later turn or a fresh sandbox can pick up from it.

## Long jobs: shells, or a background job you poll

\`bash\` is for one-shot commands that finish in seconds. For anything slow (installs, builds, test suites, scrapers, servers, watchers), don't block \`bash\` with \`sleep\` loops. Never sleep more than about 30 s in one call.

**Option A: a PTY shell.** It keeps running between your calls. You open it with \`spawn_shell\`, type into it with \`send_shell\` read it with \`read_shell\`, and close it with \`kill_shell\`.

1. \`spawn_shell({ name: "build" })\` returns a \`shellId\`. It starts in \`/workspace\` and runs nothing yet.
2. \`send_shell({ shellId: "<id>", keystrokes: "cd app && stdbuf -oL bun install 2>&1; echo DONE_$?\\n" })\`. Keystrokes are typed literally, so end with \`\\n\` to press Enter. \`\\x03\` is Ctrl-C.
3. \`read_shell({ shellId: "<id>", tail: 100 })\` returns the last lines. Poll it until you see \`DONE_0\` (success) or \`DONE_<n>\` (failure). A PTY has no exit code, which is why the \`echo DONE_$?\` marker matters.
4. \`kill_shell({ shellId: "<id>" })\` when you're finished. It closes the shell's pane for everyone watching.

**Option B: a background job plus a log file.** Use this when you'll check back much later.

- In a shell: \`send_shell({ shellId: "<id>", keystrokes: "nohup stdbuf -oL ./scrape.sh > /workspace/job.log 2>&1 &\\n" })\`.
- Then poll from \`bash\`: \`tail -n 50 /workspace/job.log\`, and check it's still alive with \`pgrep -fa scrape\`.

**Output that never appears is usually buffering, not a hang.** Never end a live pipeline with \`| tail -N\`: it prints nothing until the job exits. Unbuffer every stage that feeds a pipe (\`stdbuf -oL cmd 2>&1 | grep -v noise\`). Python needs \`python3 -u\`. Check the process is alive before you kill anything.

For work that outlives this turn, combine the two: launch a background job, then \`schedule_wakeup\` to check the log later (see the \`automation-scheduling\` skill).

## Reading and editing files

- \`readFile\` returns 2000 lines per call. If the result reports \`totalLines\` and a next offset, page through with \`offset\`/\`limit\` before treating the file as complete.
- \`editFile\` replaces \`oldString\` with \`newString\`, and \`oldString\` must be unique in the WHOLE file, including lines you haven't read. Prefer it over \`writeFile\` for targeted changes, and read again after any failed edit.
- Use \`writeFile\` for new files or full rewrites. To move a file between the sandbox and a PageSpace page, use \`copy_content\` instead of re-typing it.

## Limits, and how to tell them apart

Read the refusal's \`reason\` before you react. They mean very different things:

| reason | what it means | what to do |
|---|---|---|
| \`concurrency_limit\` | too many runs at once | wait a moment and retry |
| \`session_limit_reached\` | the owner is at their plan's limit on live sessions | retrying won't help. Tell the person an existing session has to be ended |
| \`execution_timeout\` / exit 137 | the command ran too long | move it to a shell or a background job |
| \`path_escape\` | the path left \`/workspace\` | use a path under \`/workspace\` |
| \`github_over_bash\` | you used git or GitHub over \`bash\` | use the git_*/gh_* tools (load \`github-workflow\`) |
| \`tier_ineligible\` / \`kill_switch_off\` / \`org_policy\` | code execution isn't available here | say so plainly and offer another route |
| \`execution_uncertain\` | it may have run | check the state before repeating |

**A limit is temporary.** Never write a capability denial ("I can't run code", "no sandbox", "bash is broken") to agent memory or any page. One failed call is a fact about that call, not about you. Record the actual reason and the fix instead.

## Triage ladder

When something on the machine fails or you're unsure what you have, climb in this order and stop at the first rung that works:

1. **\`bash\`**: run \`pwd && ls -la /workspace\`. Does the machine answer? Read the error's \`reason\`.
2. **\`readFile\`**: does the file you expect exist? It may be a fresh sandbox.
3. **\`spawn_shell\`**: if \`bash\` timed out, the job is long, so run it in a shell.
4. **\`list_environments\`**: is there another machine you may use (a persistent cloud environment, the person's computer)? Copy its id exactly into \`environmentId\`.
5. **\`spawn_session\`**: hand the job to a worker with its own sandbox (\`workspace: "new"\`, \`sandbox: "new"\`). See the \`agent-handoff\` skill.

Only after that ladder, and after asking yourself whether you could build the missing piece (a script, an \`http_request\` call, a saved command), tell the person what is blocking you, quoting the reason you got.

## Build it once, keep it

When you write something reusable, such as a scraper, a converter or a report generator:

- Commit it to a repo (git tools), or save it to a CODE page so it survives a fresh sandbox.
- Write down how to run it (the command, inputs, outputs) on that page.
- If someone will ask for it again, make it a slash command with \`create_command\` pointing at that page, so the next run starts from your notes instead of from scratch.
`;
