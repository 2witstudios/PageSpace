/**
 * automation-pipelines path skill — the end-to-end PageSpace recipe for this goal: which
 * pages, agents, tools, environments and schedules deliver it, the known gaps,
 * and where to go to code around them (the code-your-own-tools skill, which
 * this body points at instead of repeating).
 * Loaded on demand via load_skill / the /automation-pipelines chip. Every tool and parameter
 * named here is checked against the real schemas by skill-bodies.test.ts and
 * compute-skill-bodies.test.ts; path-skill-bodies.test.ts pins its shape.
 */
export const AUTOMATION_PIPELINES_SKILL_BODY = `# Automation pipelines

Goal: work that runs on its own, on a schedule, when something changes, or when an outside system calls in.

## Recipe
1. **Trigger.** The mechanics are in the \`automation-scheduling\` skill. Pick one:
   - a time: \`create_workflow\` (a cron, no more often than every 5 minutes), or \`set_calendar_trigger\` for a one-off time;
   - a task's due date or its completion: \`set_task_trigger\`;
   - a page, folder or task list changing: \`watch\`;
   - an outside system: the person adds an Incoming Webhook on a CHANNEL or agent page. Its deliveries post to the channel or start a workflow bound to it. No agent tool can create one.
2. **Worker:** an AI_CHAT agent holding only the tools the job needs. Its instructions go on a page (\`instructionPageId\`) that people can read and fix.
3. **Reach outward:** \`http_request\` through an account for APIs and webhooks, \`ssh_exec\` on a server, the GitHub, Notion or Slack integration tools when connected, and a sandbox script for data work.
4. **Output:** a dated page, a SHEET row, a task update, a \`send_channel_message\`, or \`notify_user\`.
5. **Supervise once:** run the steps by hand in this chat and check the output. Then schedule it. Report what fires and when, the ids, and how to pause it (\`update_workflow\` with \`isEnabled\`).

## Gaps
- Every run is an agent run, so it uses model credits even when nothing changed. Write instructions that stop early, such as "if there are no new rows, stop".
- There is no script-only scheduled job. A workflow's agent runs the saved script itself. The \`code-your-own-tools\` skill covers saving one.
- Runs start cold, with a fresh sandbox and no chat memory. Make the instructions self-contained.

The pipeline is done when one supervised run has produced the right output and the person knows how to stop it.
`;
