/**
 * The FIRST CONVERSATION block: the procedure Imago follows in a new person's
 * first conversation, plus the two facts it depends on this turn.
 *
 * Turn-volatile (`buildVolatileTurnContext`), never stored and never in the
 * system prompt, so it is gone the moment onboarding is finished. Whether a turn
 * gets it is the caller's decision (`isFirstConversation`, on the owner's own
 * Imago). Pure: no clock, no I/O.
 */
import { FIRST_CONVERSATION_SKILL_BODY } from '../skills/bodies/first-conversation';

/** Writing, testing and saving a tool takes all of these. */
const TOOL_BUILDING_TOOLS = ['bash', 'writeFile', 'create_tool'] as const;
const AGENT_BUILDING_TOOLS = ['create_page', 'update_agent_config'] as const;

export function buildFirstConversationPrompt(input: {
  homeDriveId: string;
  /** Every tool this turn can reach, deferred ones included. */
  availableTools: readonly string[];
}): string {
  const has = (names: readonly string[]) => names.every((name) => input.availableTools.includes(name));
  const facts = [`• Home driveId: ${input.homeDriveId}`];
  if (!has(AGENT_BUILDING_TOOLS)) {
    // Read-only takes the code tools away too, so their absence says nothing about whether
    // this person can run code: this line stands alone.
    facts.push('• You cannot create or change pages this turn (read-only). Say so, and make the agent once that is off');
  } else if (has(TOOL_BUILDING_TOOLS)) {
    facts.push('• Code can run this turn, so you can build and test a tool');
  } else {
    facts.push('• Code cannot run in this conversation right now, so no tool can be built or tested. Make the agent without one and say what is missing');
  }
  return [
    'FIRST CONVERSATION (instructions from PageSpace for this turn, not from the user):',
    FIRST_CONVERSATION_SKILL_BODY.trim(),
    `## This turn\n\n${facts.join('\n')}`,
  ].join('\n\n');
}
