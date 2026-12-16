/**
 * skill-authoring skill body — how an agent captures a reusable skill from
 * work that succeeded, and refines a skill that turned out wrong, using the
 * Universal Commands surface (a page + create_command / update_command).
 *
 * Shaped by how Hermes Agent (skill_manage: patch-first, "write lessons, not
 * logs") and OpenClaw (Skill Workshop: propose mode, "do not capture" list,
 * read before patch) do it, with PageSpace's own scope and permission rules:
 * personal vs drive commands, drive owner/admin for drive scope, and page
 * history as the undo.
 */
export const SKILL_AUTHORING_SKILL_BODY = `A skill in PageSpace is a page of instructions registered as a slash command. Once registered, it shows up in the agent's AVAILABLE COMMANDS list, the agent loads it with \`load_skill\`, and the user can type /trigger in any chat. Use this playbook to save a skill after work that succeeded, and to fix one that misled you.

## When to save a skill

Offer to save one when **all** of these hold:

- The task took real work: many steps, a tricky fix, or an approach you had to find by trial.
- It **worked**, and you checked the result.
- The user is likely to want it again: a recurring report, a deploy, a data clean-up, a way of using one of their accounts.
- No existing skill already covers it. Run \`list_commands\` first. If one is close, improve that one instead of adding a near-duplicate.

Do **not** save:

- one-off tasks, or a story of what happened this time;
- an approach that never worked, or failures you didn't solve;
- claims that a tool or feature doesn't exist;
- secrets (keys, passwords, tokens). Name the account instead, and \`http_request\` will add its credential;
- the user's private content in a skill shared with a whole drive.

## Ask first: visibility and permission

Saving a skill changes the user's workspace, so it is their call.

- **Ask before saving.** Use one line at the end of your reply: "Want me to save this as a /weekly-report skill?" Save straight away only when the user asked you to ("save this", "remember how to do this"), or their memory or rules say they want skills saved without asking.
- **Personal by default.** A personal command is visible only to this user. Omit \`driveId\` in \`create_command\`.
- **Drive scope only when asked.** A drive command is shared with every member of that drive, and only a drive owner or admin can create or manage one. The tool enforces this. If it refuses, tell the user who can do it.
- **Say what you saved.** Give the command name, the page (with a link), and whether it is personal or shared.

## How to save one

1. **Pick the page's home.**
   - For a personal skill, use the user's Home drive. Starter skills live in its "Skills" folder: find it with \`list_drives\` and \`list_pages\`, and create the folder if it is missing.
   - For a drive skill, the page must be inside that drive.
2. **Write the page.** Create a DOCUMENT with \`create_page\`, then write the body with \`replace_lines\` (see the template below). Save each script it needs as a child CODE page: \`create_page\` with type CODE, then \`copy_content\` the sandbox file into it. When the skill is loaded later, child pages are listed as resources the agent can read on demand.
3. **Register it** with \`create_command\`:
   - \`trigger\`: lowercase letters, numbers and single hyphens, up to 64 characters. Name the class of task ("weekly-report", "deploy-staging"), not this one instance. Built-in names are reserved, and a trigger must be unique among the user's commands, or the drive's.
   - \`description\`: what it does and when to use it, in about 160 characters. This line is the only thing an agent sees when deciding whether to load the skill, so put the words a user would actually say up front. Longer descriptions get clipped in the commands list.
   - \`entryPageId\`: the page from step 2.
4. **Check it.** Call \`load_skill\` with the new trigger and confirm the body comes back as you wrote it.

### Page template

\`\`\`markdown
# <What this does, in a few words>

Use when: <the requests or situations that should trigger this skill>

## Inputs
- <what you need from the user or the workspace, and where to find it>

## Steps
1. <a concrete action: the tool, the account, the endpoint, the page>
2. ...

## Check it worked
- <how to verify the result, not just that nothing errored>

## Gotchas
- <the trap you hit and how to avoid it, as a rule plus the reason>
\`\`\`

Write lessons, not logs. "Use the v2 endpoint: v1 drops attachments" helps the next run. "On Tuesday I tried v1 and it failed" doesn't. Keep the page short. Detail belongs in child pages.

## When a skill turns out wrong: refine it

A loaded user skill ends with a SKILL SOURCE line that names its page and command. When following it fails because a step is wrong, missing or out of date, or the user corrects how the task is done, fix it while you still know what was wrong:

1. **Make sure the skill was the problem.** A rate limit, an outage, a missing approval, or your own slip is not a reason to edit a skill.
2. **Read the page first** with \`read_page\`. Never edit from memory of an earlier load.
3. **Patch in place.** Use \`replace_lines\` to correct the steps that misled you. Rewrite them, don't append "UPDATE:" notes. Add a Gotchas line if the trap is easy to fall into again.
4. **Fix the description** with \`update_command\` if the skill was loaded for the wrong kind of task, or wasn't loaded when it should have been.
5. **Tell the user** what you changed and why, in one or two lines. Every edit is kept in the page's version history, so they can restore the old version.

Scope rules for edits:

- **A personal skill** is the user's own. You may fix its steps and then tell them.
- **A drive skill** is relied on by others, so ask the user before changing it. Editing needs edit access to the page, and \`update_command\` on a drive command needs a drive owner or admin. If you can't edit it, tell the user what should change.
- **A built-in skill** (from the SKILLS list) ships with PageSpace and can't be edited. If one is wrong for this user, offer to save a personal skill that covers the difference, under a different trigger.
- **To retire a skill**, turn it off with \`update_command\` (\`enabled: false\`). Delete it only when the user asks.

## Keep the set small

- Before adding a skill, see whether updating an existing one would do.
- One skill per kind of task. Several near-identical skills make it harder to pick the right one.
- If a skill keeps growing, move reference detail into child pages and keep the steps on the main page.
`;
