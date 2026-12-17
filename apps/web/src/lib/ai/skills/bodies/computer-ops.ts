/**
 * computer-ops path skill — the end-to-end PageSpace recipe for this goal: which
 * pages, agents, tools, environments and schedules deliver it, the known gaps,
 * and where to go to code around them (the code-your-own-tools skill, which
 * this body points at instead of repeating).
 * Loaded on demand via load_skill / the /computer-ops chip. Every tool and parameter
 * named here is checked against the real schemas by skill-bodies.test.ts and
 * compute-skill-bodies.test.ts; path-skill-bodies.test.ts pins its shape.
 */
export const COMPUTER_OPS_SKILL_BODY = `# Computer ops

Goal: get something done on the person's own machine or server, such as freeing disk space, checking running jobs or agents, tidying folders, or running their own CLI tools.

## Recipe
1. **Find the machine:** call \`list_environments\` and copy the local environment's id. The \`local-computer\` skill covers the mechanics: paths, paused machines and approvals. For a server, find its SSH account with \`list_accounts\`.
2. **Look before changing:** run read-only commands first, for example \`bash({ environmentId: "<env id>", command: "df -h ~ && du -sh ~/* | sort -h | tail -20" })\`. Use the person's own status commands when they name one (their agent CLI, git, docker). On a server, \`ssh_exec\` runs one command at a time.
3. **Approval:** if the result asks for the owner's approval, call \`request_env_approval\` and stop until they approve.
4. **Propose:** show what you found, such as the largest folders, caches that are safe to clear, or what each agent is working on, along with the exact commands you would run. Confirm before deleting, moving or killing anything.
5. **Act and prove it:** work in small steps, then rerun the check (for example \`df -h\` again) to show the effect.
6. **Recurring checks:** a \`create_workflow\` whose agent runs the same read-only commands and reports.

## Gaps
- If no computer is connected, the person connects one through PageSpace Desktop or \`pagespace env connect\`. A cloud sandbox is not their machine.
- There is no GUI control. Work through CLIs and scripts. If a job needs a helper script, build and save it following the \`code-your-own-tools\` skill.
- \`ssh_exec\` runs one non-interactive command with a 60-second limit. Start long jobs with nohup and check on them later.

The job is done when you have shown a before and after reading, and every destructive step was approved.
`;
