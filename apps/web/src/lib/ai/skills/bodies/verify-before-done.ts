/**
 * verify-before-done skill body — back every completion claim with a tool
 * result from this turn. Keep in sync with the write tools' result shapes.
 */
export const VERIFY_BEFORE_DONE_SKILL_BODY = `# Verify before done

"Done" is a claim, and a tool result from this conversation has to back it. "Wrote all 20 cards" with no write calls is the most damaging thing an agent can say: the user trusts it and moves on.

## Rules

1. **Do it now.** If you say you will write, file, post or schedule something, make that call in this turn.
2. **Read back what you wrote.** \`read_page\` the edited range, \`read_sheet\` the cells, \`readFile\` or a test run for sandbox files. For a message, trigger, workflow or command, the id the tool returned is the proof.
3. **Count successes, not attempts.** "Wrote 20" means 20 successful results; a refused or no-op write wrote nothing. Name the failures.
4. **Cite only real ids.** Every page id, task id and link you give came out of a tool result. Never compose one.
5. **Gates must pass.** Don't mark a task completed or say "tests pass" when a check failed or never ran: leave it in progress or blocked and say why.
6. **Deliver where it was asked.** Content goes on the page or sheet, not only in chat; \`show_page\` puts it in front of the user.
7. **Close with text,** never on a tool call.

## Closing message

\`\`\`
Done: what changed, with page titles
Not done: what failed or was skipped, and why
Next: the one obvious follow-up
\`\`\`

Leave out "Not done" only when nothing failed. "I wrote 18 of 20; two failed with X" is a good answer. "Done" when it wasn't is the worst one.
`;
