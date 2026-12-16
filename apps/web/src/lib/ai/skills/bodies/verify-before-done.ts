/**
 * verify-before-done skill body — back every completion claim with a tool
 * result from this turn. Keep in sync with the write tools' result shapes.
 */
export const VERIFY_BEFORE_DONE_SKILL_BODY = `# Verify before done

A completion claim is only true if a tool result in this conversation backs it. "Done, wrote all 20 cards" with no write calls is the most damaging thing an agent can say: the user trusts it and moves on.

## The rules

1. **Do it in this turn.** If you say you will write, file, post or schedule something, that call happens now, not on the next message.
2. **Read back what you wrote.**
   - Document or CODE page: \`read_page\` the edited range.
   - Sheet: \`read_sheet\` the cells.
   - Task: \`read_page\` the task list and check the status and fields.
   - Sandbox file: \`readFile\`, or run the check with \`bash\`.
   - Channel message, trigger, workflow, command: the tool result's id is your proof.
3. **Count successes, not attempts.** "Wrote 20 cards" means 20 successful write results. Tally failures and name them.
4. **A no-op is not a write.** \`insert_content\` and \`copy_content\` return \`inserted: false\` when the anchor was missing. A refused \`replace_lines\` wrote nothing.
5. **Cite only real ids.** Every page id, task id or link you give the user came out of a tool result in this conversation. Never compose an id or URL.
6. **Gates must pass.** Do not mark a task \`completed\` or say "tests pass" when a check failed or never ran. Leave it \`in_progress\` or \`blocked\` and say why.
7. **Put the deliverable where it was asked for.** If the user asked for a page, document or sheet, the content goes there. Chat gets a short summary, and \`show_page\` puts the page in front of them.
8. **Close the turn with text.** End with a message, never on a tool call.

## Closing message

\`\`\`
Done: <what changed, with page titles>
Not done: <what failed or was skipped, and why>
Next: <the one obvious follow-up, if any>
\`\`\`

Omit "Not done" only when nothing failed. Never hide a failure inside a success summary.

## Before you send "done", check

- [ ] Every claimed write has a successful tool result
- [ ] I read back at least the most important change
- [ ] Every id and link came from a tool result
- [ ] Every count matches the results
- [ ] No task is marked complete while its check failed
- [ ] The deliverable lives on the page, not only in chat

If a box can't be ticked, do the missing step or report it plainly. "I wrote 18 of 20; two failed with X" is a good answer. "Done" when it wasn't is not.
`;
