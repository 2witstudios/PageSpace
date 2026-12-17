/**
 * personal-admin path skill — the end-to-end PageSpace recipe for this goal: which
 * pages, agents, tools, environments and schedules deliver it, the known gaps,
 * and where to go to code around them (the code-your-own-tools skill, which
 * this body points at instead of repeating).
 * Loaded on demand via load_skill / the /personal-admin chip. Every tool and parameter
 * named here is checked against the real schemas by skill-bodies.test.ts and
 * compute-skill-bodies.test.ts; path-skill-bodies.test.ts pins its shape.
 */
export const PERSONAL_ADMIN_SKILL_BODY = `# Personal admin

Goal: run the person's life admin: their calendar, reminders, tasks and money.

## Recipe
1. **Calendar:** \`create_calendar_event\` accepts natural-language times, read in the person's timezone. Omit \`driveId\` for a personal event. Check for clashes first with \`check_calendar_availability\` or \`list_calendar_events\`. If they connected Google Calendar, it syncs both ways.
2. **Reminders:** \`schedule_wakeup({ at: "tomorrow 9am", prompt: "Remind them to renew the passport and send a notification." })\`. When it fires, call \`notify_user\` so the reminder reaches their phone. For something that repeats, make a recurring event or a \`create_workflow\`.
3. **Tasks:** a personal TASK_LIST with the tasks assigned to them, grouped by area (work, home, health) and given due dates. The \`task-management\` skill covers the details.
4. **Money:** a SHEET with these columns: date, item, category, amount and frequency (monthly or yearly), with totals by formula. The \`spreadsheets\` skill covers formulas. To add "a $12 monthly streaming plan", read the sheet, append one row, and read the total back.
5. **Weekly review:** a Sunday \`create_workflow\` that lists the coming week's events, overdue tasks and upcoming bills, then notifies them.

## Gaps
- There is no bank or card connection. Ask for a CSV export, have them upload it, and import it with a sandbox script, following the \`code-your-own-tools\` skill.
- You can't pay or book on their behalf. Prepare everything so they only have to click.
- Never store passwords, card numbers or ID numbers in pages.

The job is done when the event, row or task exists and you have read it back with its time in their timezone.
`;
