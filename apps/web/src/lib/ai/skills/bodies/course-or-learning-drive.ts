/**
 * course-or-learning-drive path skill — the end-to-end PageSpace recipe for this goal: which
 * pages, agents, tools, environments and schedules deliver it, the known gaps,
 * and where to go to code around them (the code-your-own-tools skill, which
 * this body points at instead of repeating).
 * Loaded on demand via load_skill / the /course-or-learning-drive chip. Every tool and parameter
 * named here is checked against the real schemas by skill-bodies.test.ts and
 * compute-skill-bodies.test.ts; path-skill-bodies.test.ts pins its shape.
 */
export const COURSE_OR_LEARNING_DRIVE_SKILL_BODY = `# Course or learning drive

Goal: a drive that teaches a topic. It has lessons to read, quizzes to practise on, a tutor to ask, and a nudge to come back.

## Recipe
1. **Structure:** one FOLDER per module and one DOCUMENT per lesson. Create each page with \`create_page\`, then write it before you start the next. Put the syllabus on the drive's home page with \`set_home_page\`.
2. **Sources:** use \`web_search\` and \`web_fetch\`, or the person's uploaded PDFs through \`read_page\`. Cite the sources at the end of each lesson.
3. **Quizzes and flashcards:** a CANVAS page per lesson, with the questions and the answer checking written in inline JS. Follow the \`canvas-websites\` skill. A canvas can't load outside data, so write the questions into the page itself.
4. **Tutor:** an AI_CHAT page set up with \`update_agent_config({ agentId: "<tutor id>", systemPrompt: "Teach from this drive's lessons. Quiz before explaining.", includePageTree: true, pageTreeScope: "drive" })\`.
5. **Progress:** use a TASK_LIST with one task per lesson, or call \`provision_form_target\` on the quiz canvas so that each attempt is saved as a row in a SHEET.
6. **Spaced practice:** a \`create_workflow\` cron (for example weekdays at 8) runs the tutor. Its instruction page says to read the progress sheet with \`read_sheet\`, pick the weakest topics, write a short drill and call \`notify_user\`.

## Gaps
- The progress SHEET or TASK_LIST is the only record of what the learner knows. Read it before you choose what to review.
- A quiz can't save answers by itself. Answers are only kept when they go through the form target.
- Simulations, generated datasets and audio go beyond what inline JS can do. Build them in a sandbox using the \`code-your-own-tools\` skill.

The drive is done when the person can open lesson 1, take its quiz, and ask the tutor about it.
`;
