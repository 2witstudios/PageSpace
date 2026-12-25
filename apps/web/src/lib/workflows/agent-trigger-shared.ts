import { z } from 'zod';
import type { db as DbType } from '@pagespace/db/db';
import { eq, and, inArray } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';

/**
 * The agent-trigger payload shared by every surface that can schedule an AI
 * agent to run later — task triggers, calendar triggers, and standalone cron
 * workflows. It answers "who runs, and with what context"; the "when" is
 * domain-specific and lives with each surface (task due_date/completion,
 * calendar event time, cron expression).
 *
 * Previously this shape was copy-pasted as AgentTriggerInput (tasks) and
 * CalendarAgentTriggerInput (calendar). Keep it here so the three surfaces can
 * never drift on what an agent trigger accepts.
 */

/** What was asked for can't be saved, and the message says why. Any other error is a failure on our side. */
export class AgentTriggerInputError extends Error {}

export const MAX_CONTEXT_PAGES = 10;

/**
 * Zod schema for the shared payload. Task triggers extend this with a
 * `triggerType` field; calendar and cron use it as-is.
 */
export const agentTriggerBaseSchema = z.object({
  agentPageId: z.string().describe('ID of the AI agent (AI_CHAT) page to execute'),
  prompt: z.string().max(10000).optional().describe('Instructions for the agent when it runs'),
  instructionPageId: z.string().nullable().optional().describe('Page ID containing detailed instructions'),
  contextPageIds: z
    .array(z.string())
    .max(MAX_CONTEXT_PAGES)
    .optional()
    .describe('Page IDs to include as reference context'),
});

export type AgentTriggerPayload = z.infer<typeof agentTriggerBaseSchema>;

export type CanViewPage = (pageId: string) => Promise<boolean>;

/** Whether an agent's chats are closed to whoever is saving (`imago-chat-access.ts`): then they can't set it to run either. */
export type IsAgentClosed = (agentPageId: string) => Promise<boolean>;

export const AGENT_NEEDS_WHOLE_ACCOUNT = 'This agent works with your whole account. Use a key with access to all drives to set it to run.';

export interface KeptPages {
  instructionPageId: string | null;
  contextPageIds: string[] | null;
}

export interface ValidateAgentTriggerParams {
  driveId: string;
  agentTrigger: AgentTriggerPayload;
  /** Whether whoever is saving can view a page, by their own credential. A page they can't view is refused as not found. */
  canViewPage: CanViewPage;
  isAgentClosed: IsAgentClosed;
  /** The pages already saved on the trigger being edited. They are left to the run, which leaves out any its person can't view. */
  kept?: KeptPages | null;
  /**
   * Names the host entity in error messages, e.g. "task list" or "event", so
   * the rejection reads naturally for the surface the user is on.
   */
  entityLabel: string;
}

export const CONTEXT_PAGES_REFUSED = 'Some context pages were not found or are not in the same drive';

/** Whether every context page is in the drive, not in trash, and one the person saving can view. */
export async function contextPagesUsable(
  database: typeof DbType,
  driveId: string,
  contextPageIds: readonly string[],
  canViewPage: CanViewPage,
): Promise<boolean> {
  const ids = [...new Set(contextPageIds)];
  if (ids.length === 0) return true;
  const found = await database.query.pages.findMany({
    where: and(inArray(pages.id, ids), eq(pages.driveId, driveId), eq(pages.isTrashed, false)),
    columns: { id: true },
    limit: ids.length,
  });
  if (found.length !== ids.length) return false;
  for (const id of ids) if (!(await canViewPage(id))) return false;
  return true;
}

/**
 * Pre-write validation shared by task, calendar, and cron trigger creation:
 *  - at least a prompt or an instruction page is provided,
 *  - the context list is within MAX_CONTEXT_PAGES,
 *  - the agent is an AI_CHAT page in the same drive, not trashed, and one the person saving can view
 *    and whose chats their credential opens,
 *  - the instruction and context pages all live in the same drive, aren't trashed,
 *    and are pages the person saving can view (pages already on the trigger being edited are not checked again).
 *
 * Returns the validated agent page id. Throws with a human-readable message on
 * the first failure.
 */
export async function validateAgentTrigger(
  database: typeof DbType,
  params: ValidateAgentTriggerParams,
): Promise<{ agentPageId: string }> {
  const { driveId, agentTrigger, canViewPage, isAgentClosed, kept, entityLabel } = params;
  const promptText = agentTrigger.prompt?.trim() ?? '';

  if (!promptText && !agentTrigger.instructionPageId) {
    throw new AgentTriggerInputError('Agent trigger needs either a prompt or instructionPageId');
  }

  const contextPageIds = agentTrigger.contextPageIds ?? [];
  if (contextPageIds.length > MAX_CONTEXT_PAGES) {
    throw new AgentTriggerInputError(`Agent trigger accepts at most ${MAX_CONTEXT_PAGES} context pages`);
  }

  const agent = await database.query.pages.findFirst({
    where: and(eq(pages.id, agentTrigger.agentPageId), eq(pages.type, 'AI_CHAT'), eq(pages.isTrashed, false)),
    columns: { id: true, driveId: true },
  });
  if (!agent || !(await canViewPage(agent.id))) throw new AgentTriggerInputError('Agent page not found or not an AI agent');
  if (agent.driveId !== driveId) throw new AgentTriggerInputError(`Agent must be in the same drive as the ${entityLabel}`);
  if (await isAgentClosed(agent.id)) throw new AgentTriggerInputError(AGENT_NEEDS_WHOLE_ACCOUNT);

  if (agentTrigger.instructionPageId && agentTrigger.instructionPageId !== kept?.instructionPageId) {
    const instrPage = await database.query.pages.findFirst({
      where: and(eq(pages.id, agentTrigger.instructionPageId), eq(pages.driveId, driveId), eq(pages.isTrashed, false)),
      columns: { id: true },
    });
    if (!instrPage || !(await canViewPage(instrPage.id))) {
      throw new AgentTriggerInputError('Instruction page not found or not in the same drive');
    }
  }

  const added = contextPageIds.filter((id) => !kept?.contextPageIds?.includes(id));
  if (!(await contextPagesUsable(database, driveId, added, canViewPage))) {
    throw new AgentTriggerInputError(CONTEXT_PAGES_REFUSED);
  }

  return { agentPageId: agent.id };
}
