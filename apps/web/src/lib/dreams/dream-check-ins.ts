/**
 * A dream's follow-ups become morning check-ins (SLP-3.5).
 *
 * Each follow-up (at most three) is scheduled through SLP-1's wakeup service
 * (`createWakeup`, the one writer of `agent_wakeups`) as a wakeup created by
 * `dream`, firing at the owner's next 09:00 local time, in the agent's
 * "Dream check-ins" conversation. That conversation is created by the agent's
 * first dream with follow-ups and reused by every later one, so the owner finds
 * every check-in in one thread.
 *
 * When a check-in fires, the wakeup delivers its prompt as a labelled turn in
 * that conversation, and the agent decides whether a message is worthwhile:
 * if it is, it writes it and calls `notify_user` (whose opt-out, quiet hours and
 * daily cap apply, SLP-2.3); if not, it says so in one line and notifies no one.
 */

import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, desc, eq, isNotNull } from '@pagespace/db/operators';
import { conversations } from '@pagespace/db/schema/conversations';
import { agentDreams, type AgentDreamFollowUp } from '@pagespace/db/schema/agent-dreams';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { createWakeup } from '@/lib/wakeups/wakeup-service';
import { nextLocalTime } from './dream-schedule';

export const DREAM_CHECK_IN_TITLE = 'Dream check-ins';
/** Follow-ups fire at this local hour, the morning after the dream. */
export const DREAM_CHECK_IN_HOUR = 9;

/** The wakeup prompt for one follow-up: what the agent reads when the check-in fires. */
export function buildCheckInPrompt(followUp: Pick<AgentDreamFollowUp, 'topic' | 'reason'>): string {
  return [
    'Morning check-in from last night\'s dream.',
    `Follow-up: ${followUp.topic}`,
    `Why: ${followUp.reason}`,
    '',
    'First look at the current state with your tools: it may already be done or no longer matter.',
    'Then decide whether a short message to the person is worthwhile right now.',
    '- If it is: write the message here, brief and specific, and call notify_user so they are told about it.',
    '- If it is not: reply with one short line saying no check-in is needed, and do not call notify_user.',
  ].join('\n');
}

/** The agent's live "Dream check-ins" conversation for its owner, created once and reused. */
export async function ensureCheckInConversation(agentPageId: string, ownerId: string): Promise<string> {
  const [known] = await db
    .select({ id: conversations.id })
    .from(agentDreams)
    .innerJoin(conversations, eq(conversations.id, agentDreams.checkInConversationId))
    .where(and(
      eq(agentDreams.agentPageId, agentPageId),
      isNotNull(agentDreams.checkInConversationId),
      eq(conversations.userId, ownerId),
      eq(conversations.isActive, true),
    ))
    .orderBy(desc(agentDreams.startedAt))
    .limit(1);
  if (known) return known.id;

  const id = createId();
  const result = await conversationRepository.createConversation(id, ownerId, agentPageId, { title: DREAM_CHECK_IN_TITLE });
  if (result !== 'created') throw new Error(`Dream check-ins conversation was not created (${result})`);
  return id;
}

export interface ScheduledCheckIns {
  conversationId: string | null;
  /** The follow-ups, each with its wakeup when one was scheduled. */
  followUps: AgentDreamFollowUp[];
  /** When they fire; null when none was scheduled. */
  fireAt: Date | null;
  /** Follow-ups the wakeup service refused (e.g. the agent's pending cap), with its reason. */
  refused: { topic: string; reason: string }[];
}

export async function scheduleDreamCheckIns(input: {
  dreamId: string;
  agentPageId: string;
  agentDriveId: string;
  ownerId: string;
  timeZone: string;
  followUps: readonly AgentDreamFollowUp[];
  now: Date;
}): Promise<ScheduledCheckIns> {
  if (input.followUps.length === 0) return { conversationId: null, followUps: [], fireAt: null, refused: [] };

  const conversationId = await ensureCheckInConversation(input.agentPageId, input.ownerId);
  await db.update(agentDreams).set({ checkInConversationId: conversationId }).where(eq(agentDreams.id, input.dreamId));

  const fireAt = nextLocalTime(input.now, input.timeZone, DREAM_CHECK_IN_HOUR);
  const followUps: AgentDreamFollowUp[] = [];
  const refused: { topic: string; reason: string }[] = [];
  for (const followUp of input.followUps) {
    const decision = await createWakeup({
      userId: input.ownerId,
      agentPageId: input.agentPageId,
      conversationId,
      driveId: input.agentDriveId,
      prompt: buildCheckInPrompt(followUp),
      fireAt,
      createdBy: 'dream',
      now: input.now,
    });
    if (decision.ok) {
      followUps.push({ ...followUp, wakeupId: decision.value.id, fireAt: fireAt.toISOString() });
    } else {
      followUps.push({ ...followUp });
      refused.push({ topic: followUp.topic, reason: decision.refusal });
      loggers.api.info('Dream check-in not scheduled', { dreamId: input.dreamId, reason: decision.refusal });
    }
  }
  const scheduled = followUps.some((followUp) => followUp.wakeupId);
  return { conversationId, followUps, fireAt: scheduled ? fireAt : null, refused };
}
