/**
 * THE PROMPT SECTIONS THE ANSWERED MESSAGE CONTRIBUTES — @mentions and command injections —
 * shared by both turns.
 *
 * Both used to compute these inline, byte for byte, inside the user-message save. A regenerate
 * (CHAT-3) answers a message that is already saved, so it needs the same sections WITHOUT the
 * save — which made the computation a function of the message text rather than of the save,
 * and gave it one home instead of four copies (`turn-duplication-ratchet.test.ts`).
 *
 * Neither section is persisted: the tokens stay in the saved content (transcripts render each as
 * a chip) and only the system prompt gains the injections.
 */

import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import type { loggers } from '@pagespace/lib/logging/logger-config';
import { processMentionsInMessage, buildMentionSystemPrompt } from '@/lib/ai/core/mention-processor';
import { buildCommandPromptSection, type CommandExecutionPlan } from '@/lib/ai/core/command-processor';
import { planCommandExecutions } from '@/lib/ai/core/command-resolver';

export interface AnsweredMessagePrompts {
  mentionSystemPrompt: string;
  commandPlans: CommandExecutionPlan[];
  commandSystemPrompt: string;
}

export async function planAnsweredMessagePrompts({
  messageContent,
  sender,
  driveId,
  isSoloHelpRequest,
  log,
  label,
}: {
  messageContent: string;
  /** Commands resolve with the SENDER's permissions — the turn's driver. */
  sender: AccessActor;
  /** The drive commands may come from; membership-verified by the resolver. */
  driveId: string | null;
  /**
   * A solo /help skips command resolution: it would resolve /help's dynamic section (a DB read
   * building the model-facing command list) only for a prompt the solo-help short-circuit never
   * sends to a model — `respondWithHelpAnswer` builds its own "used" pill and does its own read.
   */
  isSoloHelpRequest: boolean;
  log: typeof loggers.ai;
  /** The surface's log prefix, so existing log searches keep matching. */
  label: string;
}): Promise<AnsweredMessagePrompts> {
  let mentionSystemPrompt = '';
  const processedMessage = processMentionsInMessage(messageContent);
  if (processedMessage.mentions.length > 0) {
    mentionSystemPrompt = buildMentionSystemPrompt(processedMessage.mentions);
    log.info(`${label}: Found @mentions in user message`, {
      mentionCount: processedMessage.mentions.length,
      pageIds: processedMessage.pageIds,
    });
  }

  if (isSoloHelpRequest) return { mentionSystemPrompt, commandPlans: [], commandSystemPrompt: '' };

  const commandPlans = await planCommandExecutions(messageContent, sender, { driveId });
  let commandSystemPrompt = '';
  if (commandPlans.length > 0) {
    commandSystemPrompt = buildCommandPromptSection(commandPlans);
    for (const plan of commandPlans) {
      log.info(`${label}: Command resolution`, {
        kind: plan.kind,
        ...(plan.kind === 'skip' ? { reason: plan.reason } : {}),
      });
    }
  }
  return { mentionSystemPrompt, commandPlans, commandSystemPrompt };
}
