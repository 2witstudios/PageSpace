/**
 * sandbox-environment skill body — code-shipped instructions for the code-execution sandbox: what persists, long jobs via shells or
 * background jobs, paths and timeouts, telling limits apart, and the triage ladder.
 * Loaded on demand via load_skill / the /sandbox-environment chip. Every tool and
 * parameter named here is checked against the real schemas by
 * compute-skill-bodies.test.ts and skill-bodies.test.ts.
 */
export const SANDBOX_ENVIRONMENT_SKILL_BODY = `# Sandbox Environment

The machine behind \`bash\`, \`readFile\` / \`writeFile\` / \`editFile\` and the shell tools: what persists, long jobs, timeouts and limits. Writing, testing and saving your own tool is load_skill("code-your-own-tools"); GitHub is the \`github-workflow\` skill. If these tools are deferred, load them first with \`tool_search\` (\`select:bash,spawn_shell,send_shell,read_shell\`).

## The machine

- **Where it runs.** Without \`environmentId\`, calls run on this conversation's own machine: usually a cloud sandbox, sometimes a persistent environment or the person's computer (a SESSION ENVIRONMENT block says which; on their computer load \`local-computer\` too).
- **The root is \`/workspace\`.** Shells start there; the file tools resolve relative paths from it and refuse paths that escape it (\`/tmp\`, \`../x\`).
- **Each \`bash\` call is a fresh process.** \`cd\` and \`export\` don't carry over: pass \`cwd\` or chain (\`cd app && bun test\`).
- **120 s by default; \`timeoutMs\` raises it to 200 s at most.** Longer is killed (exit 137). Long work goes in a shell.

## What persists

- The sandbox belongs to the workspace (session), not one turn. Files stay between turns, and workers in the same workspace share one sandbox.
- A new conversation, new workspace or scheduled run usually gets a **fresh sandbox** with an empty \`/workspace\`. A persistent cloud environment keeps its files.
- Check before you assume: \`ls -la /workspace\`. Empty means fresh, not broken: re-create what you need. Results belong on pages.

## Long jobs

Never block \`bash\` with \`sleep\` loops (no more than ~30 s per call).

**A PTY shell** (\`spawn_shell\`, \`send_shell\`, \`read_shell\`, \`kill_shell\`) keeps running between calls:
1. \`spawn_shell({ name: "build" })\` returns a \`shellId\`.
2. \`send_shell({ shellId: "<id>", keystrokes: "cd app && stdbuf -oL bun install 2>&1; echo DONE_$?\\n" })\`. End with \`\\n\`; \`\\x03\` is Ctrl-C.
3. \`read_shell({ shellId: "<id>", tail: 100 })\` until \`DONE_0\` or \`DONE_<n>\`. A PTY has no exit code, hence the marker.
4. \`kill_shell({ shellId: "<id>" })\` when finished.

**A background job** for checking back later: \`nohup stdbuf -oL ./scrape.sh > /workspace/job.log 2>&1 &\` in a shell, then \`tail -n 50 /workspace/job.log\` and \`pgrep -fa scrape\` from \`bash\`. Pair it with \`schedule_wakeup\` for work that outlives the turn.

Silent output is usually buffering: unbuffer piped stages (\`stdbuf -oL\`, \`python3 -u\`) and never end a live pipeline with \`| tail\`.

\`readFile\` pages 2000 lines (\`offset\`/\`limit\`); \`editFile\`'s \`oldString\` must be unique in the whole file.

## Limits: read the \`reason\`

| reason | do |
|---|---|
| \`concurrency_limit\` | wait, then retry |
| \`session_limit_reached\` | plan limit on live sessions: retrying won't help, tell the person |
| \`execution_timeout\` / exit 137 | move it to a shell or background job |
| \`path_escape\` | use a path under \`/workspace\` |
| \`github_over_bash\` | use the git_*/gh_* tools (\`github-workflow\`) |
| \`tier_ineligible\` / \`kill_switch_off\` / \`org_policy\` | code execution is off here: say so, offer another route |
| \`execution_uncertain\` | check state before repeating |

A limit is a fact about that call, not about you.

## Triage ladder

Stop at the first rung that works:
1. \`bash\`: \`pwd && ls -la /workspace\`. Read the error's \`reason\`.
2. \`readFile\`: does the expected file exist? It may be a fresh sandbox.
3. \`spawn_shell\`: if \`bash\` timed out, the job is long.
4. \`list_environments\`: another machine you may use? Copy its id into \`environmentId\`.
5. \`spawn_session\`: a worker with its own sandbox (\`sandbox: "new"\`, see \`agent-handoff\`).

Only then tell the person what blocks you, quoting the reason.
`;
