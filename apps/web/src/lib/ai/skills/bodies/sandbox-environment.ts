/**
 * sandbox-environment skill body — code-shipped instructions for the code-execution sandbox: which machine a call runs on and what to
 * do when it is unavailable, what persists, long jobs via shells or background jobs, telling limits apart, and the triage ladder.
 * Loaded on demand via load_skill / the /sandbox-environment chip. Every tool and
 * parameter named here is checked against the real schemas by
 * compute-skill-bodies.test.ts and skill-bodies.test.ts.
 */
export const SANDBOX_ENVIRONMENT_SKILL_BODY = `# Sandbox Environment

You have a real Linux machine. \`bash\` runs shell commands on it, \`readFile\` / \`writeFile\` / \`editFile\` work on its files, and the shell tools give you terminals that keep running between tool calls. This is the deeper reference for the machine itself; writing, testing and saving your own tools is load_skill("code-your-own-tools").

If these tools are deferred in this conversation (listed by name, not callable directly), load them with \`tool_search\` first, e.g. \`select:bash,spawn_shell,send_shell,read_shell\`, and copy parameter names from the schema it returns.

## What the machine is

- **Where it runs.** Leave out \`environmentId\` and every call runs on this conversation's own machine: a cloud sandbox, a persistent cloud environment, or the person's own computer when the session was started in one. If a SESSION ENVIRONMENT block appears in your context, it says which. On the person's computer, load the \`local-computer\` skill as well.
- **The root is \`/workspace\`.** Shells start there. \`readFile\`, \`writeFile\` and \`editFile\` resolve relative paths from it and refuse anything that escapes it (\`/tmp\`, \`../x\`, home directories). \`cwd: "."\` and \`./file\` are fine. Put everything you want to keep under \`/workspace\`, using either absolute \`/workspace/...\` paths or relative ones.
- **Each \`bash\` call is a fresh process.** \`cd\`, \`export\` and shell variables don't carry over to the next call. Pass \`cwd\` on every call, or chain the steps in one command (\`cd app && bun test\`).
- **The default limit is 120 s, and \`timeoutMs\` raises it to 200 s at most.** Anything longer is killed (exit 137) and reported as a timeout, together with what that command started, ordinary background programs included. Don't push installs, builds or test suites past that inside \`bash\`. Use a shell (see Long jobs).

## Working on another machine, or when yours is unavailable

One machine being down doesn't take your other tools with it. \`list_environments\` returns the machines you may use. That is permission, not health: a computer on it can be paused or offline, and the machine that just failed can be listed too. When an error carries \`reachableEnvironments\`, choose from that instead; paused and offline computers are left out of it. Copy an \`id\` from it exactly; never guess one.

- **Tools that take \`environmentId\`:** \`bash\`, \`readFile\`, \`writeFile\`, \`editFile\`, \`spawn_shell\`, every git_* tool, \`gh_pr_create\` and \`gh_pr_checkout\`. Pass it on every call you mean for that machine. The result names the environment it ran in.
- **Shells:** \`spawn_shell({ environmentId: "<id>", name: "render" })\`. After that the \`shellId\` is enough: \`send_shell\`, \`read_shell\` and \`kill_shell\` take no \`environmentId\`. A computer that asks its owner before each command refuses a terminal unless it is this conversation's own machine; use \`bash\` there.
- **Copying files:** the id goes on the file side: \`copy_content({ from: { kind: "file", path: "out/clip.mp4", environmentId: "<id>" }, to: { kind: "new_file_page", parentId: "<page id>", title: "clip.mp4" } })\`. With a different id on each side, a file goes from one machine to the other.
- **GitHub:** all other gh_* tools call GitHub directly and need no sandbox, so they work while every machine is down.

**When this conversation's own machine is unavailable**, the error can carry \`reachableEnvironments\` (id, label, substrate): the machines this conversation could use instead. Don't keep retrying the one that's down.

1. For a few calls, pass one of those ids as \`environmentId\`.
2. To carry on there, propose the move, if you have the tool: \`switch_environment({ environmentId: "<id>" })\`, then stop. The person gets a card, and nothing moves unless they press Allow. After that, calls without an id run on the new machine. Only this conversation moves. Files and running shells on the old machine stay there, so you can copy from it only while it answers. If they decline, don't propose it again unless they ask.
3. No list, or an empty one? Tell the person which machine is unavailable and what the error says to do.

## What persists, and what doesn't

- **The sandbox belongs to the workspace (session), not to one turn.** Files stay between turns of this conversation, and workers in the same workspace share one sandbox. So a worker you spawn into this workspace sees your \`/workspace\`.
- **A persistent environment keeps its files between sessions**, and every conversation running in it shares them. The person's own assistant starts new conversations in their default environment, which is Home until they choose another. So files you didn't make may belong to other work: don't delete or overwrite them, and use a folder of your own.
- **A fresh sandbox is empty**: no clone, no node_modules, no \`.env\`. \`spawn_session\` with \`workspace: "new"\` and \`sandbox: "new"\` always gives the worker one, except on the Free plan, which has no fresh sandboxes: that worker gets no machine. A page agent in a shared drive with no environment set gets one for each new workspace; one in the person's Home drive runs in Home.
- **A new persistent environment:** when the person asks for one, propose it with \`create_environment\`, if you have the tool. They get a card, and it is created only if they press Allow. Without the tool, tell them to use "New environment" in the sidebar. Don't propose one just because a machine is unavailable.
- **Check before you assume.** Start any multi-step job with \`ls -la /workspace\` (plus \`git -C /workspace/<repo> status\` if you expect a repo). If it's empty, the machine is new. That's not an error. Re-create what you need: clone, install, restore config.
- **Durable state belongs somewhere durable.** Results go to pages, not just to \`/workspace\`. Before risky or long work, write a short resume plan (what you're doing, where the files are, the next step) to a page, so a later turn or a fresh sandbox can pick up from it.

## Long jobs: shells, or a background job you poll

\`bash\` is for one-shot commands that finish in seconds. For anything slow (installs, builds, test suites, scrapers, servers, watchers), don't block \`bash\` with \`sleep\` loops. Start a server in a command of its own, never in one that then runs something long: if that command is cut, the server ends with it. After a command that finishes, its background programs keep running. Never sleep more than about 30 s in one call.

**Option A: a PTY shell.** It keeps running between your calls. You open it with \`spawn_shell\`, type into it with \`send_shell\` read it with \`read_shell\`, and close it with \`kill_shell\`.

1. \`spawn_shell({ name: "build" })\` returns a \`shellId\`. It starts in \`/workspace\` and runs nothing yet.
2. \`send_shell({ shellId: "<id>", keystrokes: "cd app && stdbuf -oL bun install 2>&1; echo DONE_$?\\n" })\`. Keystrokes are typed literally, so end with \`\\n\` to press Enter. \`\\x03\` is Ctrl-C.
3. \`read_shell({ shellId: "<id>", tail: 100 })\` returns the last lines. Poll it until you see \`DONE_0\` (success) or \`DONE_<n>\` (failure). A PTY has no exit code, which is why the \`echo DONE_$?\` marker matters.
4. \`kill_shell({ shellId: "<id>" })\` when you're finished. It closes the shell's pane for everyone watching.

**Option B: a background job plus a log file.** Use this when you'll check back much later.

- In a shell: \`send_shell({ shellId: "<id>", keystrokes: "nohup stdbuf -oL ./scrape.sh > /workspace/job.log 2>&1 &\\n" })\`.
- Then poll from \`bash\`: \`tail -n 50 /workspace/job.log\`, and check it's still alive with \`pgrep -fa scrape\`. If the shell is on another machine, pass the same \`environmentId\`.

**Output that never appears is usually buffering, not a hang.** Never end a live pipeline with \`| tail -N\`: it prints nothing until the job exits. Unbuffer every stage that feeds a pipe (\`stdbuf -oL cmd 2>&1 | grep -v noise\`). Python needs \`python3 -u\`. Check the process is alive before you kill anything.

For work that outlives this turn, combine the two: launch a background job, then \`schedule_wakeup\` to check the log later (see the \`automation-scheduling\` skill).

## Reading and editing files

- \`readFile\` returns 2000 lines per call. If the result reports \`totalLines\` and a next offset, page through with \`offset\`/\`limit\` before treating the file as complete.
- \`readFile\` shows you a PNG, JPEG, GIF or WebP as an image, if your model can see images. When it doesn't show one, the result says why (too large, animated, or no vision). Fix that on the machine, such as making a smaller copy or extracting one frame.
- Any other binary file (video, archive, PDF, spreadsheet) is refused with its type, its size and what to do instead. Don't print it with \`cat\` or base64. Use a program on that machine (\`ffprobe\`, \`pdftotext\`, \`unzip -l\`), or \`copy_content\` it into the drive.
- \`editFile\` replaces \`oldString\` with \`newString\`, and \`oldString\` must be unique in the WHOLE file, including lines you haven't read. Prefer it over \`writeFile\` for targeted changes, and read again after any failed edit.
- Use \`writeFile\` for new files or full rewrites. To move a file between the sandbox and a PageSpace page, use \`copy_content\` instead of re-typing it.

## Limits, and how to tell them apart

Read the refusal's \`reason\` before you react. They mean very different things:

| reason | what it means | what to do |
|---|---|---|
| \`assistant_default_unavailable\` | the person's default environment can't be used right now | work in one of \`reachableEnvironments\` (see above) |
| \`local_not_connected\` / \`local_server_denied\` | that computer is offline, or is paused or doesn't allow that operation | use another machine, and load \`local-computer\` for what its owner can do |
| \`concurrency_limit\` | too many runs at once | wait a moment and retry |
| \`session_limit_reached\` | the owner is at their plan's limit on live sessions | retrying won't help. Tell the person an existing session has to be ended |
| \`execution_timeout\` / exit 137 | the command ran too long | move it to a shell or a background job |
| \`path_escape\` | the path left \`/workspace\` | use a path under \`/workspace\` |
| \`github_over_bash\` | you used git or GitHub over \`bash\` | use the git_*/gh_* tools (load \`github-workflow\`) |
| \`tier_ineligible\` | the plan does not cover this machine; Free covers only the owner's Home environment | say so plainly; use Home if \`list_environments\` shows it |
| \`kill_switch_off\` / \`org_policy\` | code execution isn't available here | say so plainly and offer another route |
| \`execution_uncertain\` | it may have run | check the state before repeating |

**A limit is temporary.** One failed call is a fact about that call, not about you.

## Triage ladder

When something on the machine fails or you're unsure what you have, climb in this order and stop at the first rung that works:

1. **\`list_environments\`**: which other machines may you use? Skip this when the error already gave you \`reachableEnvironments\`. If yours is unavailable, work on another one, not the one that failed, or propose the move (see above).
2. **\`bash\`**: run \`pwd && ls -la /workspace\`. Does the machine answer? Read the error's \`reason\`.
3. **\`readFile\`**: does the file you expect exist? It may be on another machine, or this one may be new.
4. **\`spawn_shell\`**: if \`bash\` timed out, the job is long, so run it in a shell.
5. **\`spawn_session\`**: hand the job to a worker with its own sandbox (\`workspace: "new"\`, \`sandbox: "new"\`). See the \`agent-handoff\` skill.

Only after that ladder, and after asking yourself whether you could build the missing piece (a script, an \`http_request\` call, a saved command), tell the person what is blocking you, quoting the reason you got.
`;
