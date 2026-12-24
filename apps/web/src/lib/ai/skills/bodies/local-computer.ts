/**
 * local-computer skill body — code-shipped instructions for the person's own computer through the local environment bridge:
 * finding it, addressing it, approvals, refusals, and how the person connects one.
 * Loaded on demand via load_skill / the /local-computer chip. Every tool and
 * parameter named here is checked against the real schemas by
 * compute-skill-bodies.test.ts and skill-bodies.test.ts.
 */
export const LOCAL_COMPUTER_SKILL_BODY = `# Local Computer

A person can connect their own computer to PageSpace as a **local environment**. Once it's connected, you can run commands and read and write files on their real machine, with their own files, their installed apps and CLIs, their network and their logged-in tools. That reaches things no cloud sandbox can: a local repo with their credentials, a spreadsheet on their desktop, a dev server, a printer, a VPN-only service. This skill covers finding that machine, using it safely, and what to tell the person when it isn't connected yet.

If these tools are deferred here, load them first: \`tool_search\` with \`select:list_environments,bash,readFile,writeFile\`.

## Is there a computer I can reach?

You are not told by default. Ask the tool: call \`list_environments\`. It returns every machine you may run on, each with an opaque \`id\`, a \`label\` and a \`substrate\`:

- \`substrate: "local"\` is a person's own computer.
- \`substrate: "sprite"\` is a PageSpace cloud sandbox or persistent cloud environment.
- The first row is this conversation's own machine, addressed by the conversation's own id.

If a SESSION ENVIRONMENT block appears in your context, this session already runs on that machine. Leave out \`environmentId\` and every call goes there. The block also lists what the owner allows (read files, write files, run commands, open terminals) and says whether the machine is connected or paused.

## Addressing it

- To use a machine other than the conversation's own, pass \`environmentId\` with an id **copied exactly** from \`list_environments\`. Never type a name, a label, a branch or an id from an earlier conversation. Those don't exist and are refused. If an id is refused, call \`list_environments\` again.
- When you tell the person where something ran, use the \`label\` ("your MacBook"), not the id.
- Every result names the environment it actually ran in. Check it before you report.

Example: \`bash({ environmentId: "<id copied from list_environments>", command: "git status", cwd: "projects/site" })\`

## Paths on their computer

- Commands start in the folder the owner allowed (the first root in their policy), and tool paths are relative to it. In a \`readFile\`/\`writeFile\` path, \`/workspace\` means that folder.
- **There is no \`/workspace\` directory on their computer.** Inside a shell command, use relative paths or \`pwd\`, never \`/workspace/...\`.
- The machine's policy limits which folders and commands are allowed. Paths outside the allowed roots are refused.

## Approvals: when the machine asks its owner

At the default access level ("Ask me"), the machine freezes a new kind of command until its owner clicks Allow. You'll get a refusal with reason \`local_approval_required\`, a \`challengeId\` and an \`envId\`. Then:

1. Call \`request_env_approval({ challengeId: "<from the result>", envId: "<from the result>" })\`, passing both values verbatim.
2. **STOP.** Call no other tool and don't call finish. Your turn ends, and the owner sees the exact frozen command with Allow and Deny.
3. When they answer, the outcome comes back as that tool's result (\`allowed\` with the command's output, \`denied\`, \`expired\`, ...). Continue from there.

Do not retry or rephrase the original command while an approval is pending: the owner approves exactly what was frozen, and a new command just freezes again. Approvals are remembered per program (approving \`git status\` lets later \`git\` commands run), so the first command of each kind is the one that asks. Batch related work into the same programs to keep the clicks down.

## When it refuses

Read the \`reason\`. None of these are fixed by retrying:

| reason | what happened | what to tell the person |
|---|---|---|
| \`local_not_connected\` | the bridge isn't running | run \`pagespace env connect <enrollmentId>\` on that computer (or reopen PageSpace Desktop if they paired through it), then say "try again" |
| paused | the owner pressed Stop | it's paused. Nothing runs until they resume it, so ask them to |
| \`local_server_denied\` | that operation isn't enabled for this environment | the owner enables it on the environment's settings page |
| \`local_bind_denied\` | the owner's policy doesn't let you use this machine | only the owner can change it |
| \`local_machine_denied\` | the computer's own policy file refused it | pass on the machine reason and the fix it names (for example, adding a folder to "roots", or \`pagespace env policy\` to inspect it) |

A refusal means this machine and this operation, right now. Offer the cloud sandbox for work that doesn't need their machine.

## How the person connects a computer

If they want you on their machine and \`list_environments\` shows no \`local\` row, tell them how:

- **PageSpace Desktop (easiest):** pair the computer from the desktop app. They approve it in the browser, pick a project folder and choose an access level ("Ask me" is the default, and "Full access" asks them to confirm).
- **CLI:** a drive owner or admin creates a **New environment → This computer** in the sidebar, which shows a one-time enrollment code. On the computer:
  - \`pagespace env enroll <enrollmentId> <code>\` (once)
  - \`pagespace env connect <enrollmentId>\` (keep it running while you work)

  The machine's policy file (\`~/.pagespace/env-policy.json\`) decides which folders and operations are allowed.

Be straight about what it means: commands run as them, with their privileges, on their real files. Suggest "Ask me" until they trust the workflow.

## Working well on someone's real machine

- **Read before you write.** \`ls\`, \`git status\` and \`cat\` first. Say what a command will change before you run it, especially deletes, moves, installs and anything that touches credentials.
- **Prefer reversible steps:** a new branch, a copy, a dry run.
- **Show the effect.** Before anything destructive, show what you found and the exact commands you'd run, and confirm. Afterwards rerun the same read-only check (\`df -h\` before and after a cleanup) so the change is proven.
- **Servers:** a server is reached through its SSH account (find it with \`list_accounts\`) and \`ssh_exec\`, which runs one non-interactive command per call with a 60-second limit. Start long jobs with nohup and check back.
- **No GUI control.** Work through CLIs and scripts; a helper script you'll reuse belongs in a saved tool (the \`code-your-own-tools\` skill).
- **GitHub:** \`bash\` refuses \`git clone\`/\`fetch\`/\`pull\`/\`push\` and \`gh\` everywhere, this machine included. Use the git_*/gh_* tools (the \`github-workflow\` skill). Local-only git (\`status\`, \`diff\`, \`log\`, \`commit\`) is fine in \`bash\`.
- **Long jobs:** the same rules as the sandbox (the \`sandbox-environment\` skill). Run them in the background with a log file, and poll.
- **Results:** save what matters to a PageSpace page, so it's available when the computer is off.
`;
