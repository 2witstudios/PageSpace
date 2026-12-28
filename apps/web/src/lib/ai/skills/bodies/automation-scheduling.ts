/**
 * automation-scheduling skill body — code-shipped instructions for acting later: wakeups, watches, cron workflows, and task and
 * calendar triggers, with when to use which.
 * Loaded on demand via load_skill / the /automation-scheduling chip. Every tool and
 * parameter named here is checked against the real schemas by
 * compute-skill-bodies.test.ts and skill-bodies.test.ts.
 */
export const AUTOMATION_SCHEDULING_SKILL_BODY = `# Automation and Scheduling

You can act later, not just now. You can check back on something, react when pages change, run an agent every morning, or fire when a task is done or a meeting starts. Never tell the person "I can't remind you" or "I can't do this on a schedule". Pick the right mechanism below and set it up.

If these tools are deferred here, load them first: \`tool_search\` with \`select:schedule_wakeup,watch,create_workflow\` (plus the trigger tools you need).

## Which one to use

| The person wants... | Use | Where it runs |
|---|---|---|
| "check back in an hour", "remind me tomorrow at 9", "look again once the deploy finishes" | \`schedule_wakeup\` | **this** conversation, with your context |
| "tell me when someone edits the spec", "react to changes in this folder or task list" | \`watch\` | **this** conversation, batched |
| "every weekday at 9, summarize...", any recurring cron-style job | \`create_workflow\` | a new run of an agent, each time |
| "when this task is due" / "when this task is marked done" | \`set_task_trigger\` | a new run of an agent |
| "at 3pm on Friday", "when this meeting starts", a one-off time-bound job | \`set_calendar_trigger\` | a new run of an agent |

The rule of thumb: **wakeups and watches are for you, in this thread. Workflows and triggers are for an agent, running on its own.** Use a wakeup for a follow-up the person expects to see in this conversation. Use a workflow or trigger for standing automation that should keep running whether or not anyone opens this chat.

## schedule_wakeup: a note to your future self

\`\`\`
schedule_wakeup({ delaySeconds: 3600, prompt: "Check whether PR #412's CI passed (gh_pr_checks). If green, tell the person it's ready to merge. If red, read the failing run and summarize the cause." })
\`\`\`

- Give exactly one of \`delaySeconds\` (at least 60 seconds, at most 90 days) or \`at\`, which takes ISO 8601 or natural language ("tomorrow 9am") read in the person's timezone.
- The prompt is what you'll read when it fires, so make it **self-contained**: what to check, how, and what to do with each outcome.
- It fires here as a "Scheduled wakeup" message, and the person sees your reply in this thread.
- Pair it with a background job for long compute: launch the job with a log file, then wake up to read the log, instead of blocking a tool call.

## watch: wake when things change

\`\`\`
watch({ folderIds: ["<folder id>"], operations: ["create", "update"], prompt: "Summarize what changed and flag anything that blocks the launch.", expiresIn: "2w" })
\`\`\`

- Give exactly one of \`pageIds\`, \`folderIds\` (everything inside, at any depth) or \`taskListId\`. All targets must be in one drive.
- Changes within a 2-minute window are batched into one wakeup that lists who changed what. Your own edits never wake you. It fires at most 24 times a day.
- It lasts 7 days by default (\`expiresIn\` takes up to 90 days: seconds, or "12h", "3d", "2w").

**Limits and cleanup:** at most **20 pending** wakeups and watches per agent. \`list_wakeups\` shows them all, and \`cancel_wakeup\` removes one: \`cancel_wakeup({ wakeupId: "<id>" })\`. Cancel the ones you no longer need and tell the person what's still scheduled.

## create_workflow: recurring agent runs

\`\`\`
create_workflow({
  driveId: "<drive id>",
  name: "Weekday activity digest",
  cronExpression: "0 9 * * 1-5",
  timezone: "America/New_York",
  agentTrigger: { agentPageId: "<agent page id>", instructionPageId: "<instructions page id>", contextPageIds: ["<page id>"] }
})
\`\`\`

- Cron fires **no more often than every 5 minutes**. The time is read in \`timezone\` (default: the person's timezone, then UTC).
- \`agentTrigger.agentPageId\` is the AI agent (AI_CHAT page) that runs. Find ids with \`list_agents\`. The agent and any instruction or context pages must be in the workflow's drive. Give either a \`prompt\` or an \`instructionPageId\`. A page is better for anything longer than a sentence, because people can read and edit it.
- Manage workflows with \`list_workflows\` and \`update_workflow\` (rename, reschedule, or pause and resume with \`isEnabled\`), and remove one with \`delete_workflow\`.

## set_task_trigger and set_calendar_trigger: event-bound runs

- \`set_task_trigger({ taskId: "<task id>", triggerType: "completion", agentPageId: "<agent page id>", prompt: "..." })\`. \`triggerType\` is \`due_date\` (the task needs a due date set first) or \`completion\`. Use the **task id**, not the task's linked page id. Remove it with \`delete_task_trigger\`.
- \`set_calendar_trigger\` either attaches to an existing event (\`calendarEventId\`) or creates a scheduling event when there isn't one (\`triggerAt\` plus \`driveId\`, optionally \`timezone\` and \`name\`). It returns the \`calendarEventId\`. Remove it with \`delete_calendar_trigger\`.
- Calling either again on the same task or event replaces the trigger.

## Scheduled runs start cold: write for that

A workflow or trigger run is a **new conversation**. The agent doesn't remember this chat, and its sandbox is usually a **fresh sandbox** with an empty \`/workspace\` (on the Free plan it has none, so it can't run code). So the instructions must be self-contained:

- **What:** the goal, and the page ids and repo URLs it needs.
- **Setup:** "clone https://github.com/owner/app.git into app, then install dependencies". Don't assume files from a previous run exist.
- **Output:** where to write the result (a page id, a channel via \`send_channel_message\`, a task update).
- **Failure:** what to do when a step fails (report the error to page X, and don't mark the task done).

Keep the instructions on a page (\`instructionPageId\`) so people can read and fix them. Do one supervised run first: run the steps yourself in this conversation, confirm the output, then schedule it.

## Outside triggers, and what each run costs

- **An outside system calling in:** the person adds an Incoming Webhook on a CHANNEL or agent page. Its deliveries post to the channel or start a workflow bound to it. No agent tool can create one, so tell them where to add it.
- **Every run is an agent run.** It uses model credits even when nothing changed, so write instructions that stop early ("if there are no new rows, stop without posting").
- **No script-only jobs.** A scheduled script still runs through the workflow's agent, which executes the saved script (the \`code-your-own-tools\` skill covers saving one).

## Verify and report

After creating anything scheduled, tell the person exactly what you set up: the mechanism, when it fires (in their local time, as the tool returned it), what it will do, and the id needed to change or cancel it. Quote ids and times from the tool result, never from memory.

## Build automation once, reuse it

Recurring work is the best case for building something durable. Write the procedure to a page, schedule it with a workflow, and if people will also run it by hand, register the same page as a slash command with \`create_command\`.
`;
