/**
 * content-pipeline path skill — the end-to-end PageSpace recipe for this goal: which
 * pages, agents, tools, environments and schedules deliver it, the known gaps,
 * and where to go to code around them (the code-your-own-tools skill, which
 * this body points at instead of repeating).
 * Loaded on demand via load_skill / the /content-pipeline chip. Every tool and parameter
 * named here is checked against the real schemas by skill-bodies.test.ts and
 * compute-skill-bodies.test.ts; path-skill-bodies.test.ts pins its shape.
 */
export const CONTENT_PIPELINE_SKILL_BODY = `# Content pipeline

Goal: turn raw material (a transcript, a recording, notes) into posts for each platform. Nothing goes out until the person has reviewed it.

## Recipe
1. **Inputs:** the transcript goes into an Inbox folder as a FILE page, or pasted into a DOCUMENT. Read it with \`read_page\`.
2. **Voice:** a "Voice profile" DOCUMENT holds the tone, banned words and three example posts. Every drafting agent reads it first.
3. **Extract:** an extractor agent, an AI_CHAT page set up with \`update_agent_config\`, turns the material into idea cards: one task per hook, quote or story on a TASK_LIST. It writes each card as it goes, then counts the cards on the board before it reports a number.
4. **Draft:** one agent per platform (LinkedIn, X, newsletter, blog) turns cards into drafts in a Pending folder: DOCUMENT pages for text, CANVAS pages for visual ads, with images from \`generate_image\`. Long batches go to \`spawn_session\` workers.
5. **Review:** the person approves a draft by moving it from Pending to Approved. A \`watch\` on Approved can start the next step.
6. **Schedule:** \`create_calendar_event\` sets each publish date. \`set_calendar_trigger\` runs an agent at that time to prepare the final copy.

## Gaps
- There is no posting tool for social platforms. You can publish with \`http_request\` through an account the person added for that platform's API, with their approval for each post. Otherwise, hand them the final copy.
- There is no transcription tool. If only audio or video was uploaded, transcribe it in a sandbox (for example with whisper), following the \`code-your-own-tools\` skill.
- When the person changes the creative direction, update the Voice profile first, then redraft.

The pipeline is done when every card has a draft in Pending and nothing has been published without the person's approval.
`;
