/**
 * meeting-notes path skill — the end-to-end PageSpace recipe for this goal: which
 * pages, agents, tools, environments and schedules deliver it, the known gaps,
 * and where to go to code around them (the code-your-own-tools skill, which
 * this body points at instead of repeating).
 * Loaded on demand via load_skill / the /meeting-notes chip. Every tool and parameter
 * named here is checked against the real schemas by skill-bodies.test.ts and
 * compute-skill-bodies.test.ts; path-skill-bodies.test.ts pins its shape.
 */
export const MEETING_NOTES_SKILL_BODY = `# Meeting notes

Goal: every meeting ends with notes, decisions and action items that land where the work happens.

## Recipe
1. **Zoom:** when the person has Zoom connected with a target drive, the transcript of each recorded meeting arrives by itself as a DOCUMENT titled "date — topic", already holding a summary and action items. Find it with \`glob_search\` or \`list_pages\`, then read it with \`read_page\`.
2. **Other sources** (Meet, Teams, a phone recording, typed notes): the person uploads the transcript as a FILE page or pastes it in. Read it with \`read_page\`.
3. **Notes page:** one DOCUMENT per meeting in a Meetings folder. It lists attendees, decisions, open questions, and action items, each with an owner and a due date. Quote the transcript for anything contested, and don't invent decisions.
4. **Tasks:** turn each action item into a \`create_task\` on the team's TASK_LIST, with an \`assigneeId\` from \`list_drive_members\` and a \`dueDate\`, and link the notes page.
5. **Follow up:** \`set_task_trigger\` on due dates, or a \`schedule_wakeup\` to check progress. Build the next agenda from items that are still open.
6. **Before a meeting:** \`list_calendar_events\` to find it, then a one-page brief drawn from past notes on the same topic.

## Gaps
- Only Zoom transcripts arrive automatically. For other sources, a \`watch\` on the upload folder can run the same steps on each new file.
- There is no audio transcription tool. Transcribe recordings in a sandbox (for example with whisper), following the \`code-your-own-tools\` skill.
- Send notes to attendees only with the person's approval (see the \`email\` skill).

The job is done when every action item is a task with an owner and the notes link to those tasks.
`;
