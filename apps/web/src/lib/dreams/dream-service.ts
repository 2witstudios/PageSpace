/**
 * One dream (SLP-3.2 – SLP-3.4): gather → consolidate Agent Memory → journal →
 * follow-ups.
 *
 *   1. Claim the agent: an `agent_dreams` row in `running` (the partial unique
 *      index lets one dream run per agent, so the cron and "Dream now" never
 *      overlap). A run left `running` by a crash is failed after 30 minutes.
 *   2. Choose the model (`chooseDreamModel`: the background model, or the
 *      local one on-prem — skipped with a log entry when there is none).
 *   3. Gather the owner's conversations with the agent and the activity it
 *      can reach since its last successful dream (`gatherDreamInputs`).
 *   4. Reserve the owner's credits before the one model call (the
 *      `reserveMemoryCall` gate, which also re-checks the tier), run it, and
 *      settle once through `AIMonitoring.trackUsage` with source `dream`.
 *   5. Record the dream's org provenance BEFORE writing a page from it
 *      (D-OW-62: a write that then fails only over-attributes, which
 *      withholds, never leaks).
 *   6. Rewrite Agent Memory within policy (`buildConsolidatedMemory`) and
 *      write the `Dreams/<date>` journal (`dream-pages.ts`).
 *   7. Keep up to three follow-ups on the row.
 *
 * Every outcome is recorded on the row: `succeeded`, `skipped` (nothing was
 * spent: nothing new, no credits, no local model) or `failed`, with an error
 * worded for the owner.
 */

import { generateObject } from 'ai';
import { db } from '@pagespace/db/db';
import { and, desc, eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import {
  agentDreams,
  type AgentDreamFollowUp,
  type AgentDreamTrigger,
  type AgentDreamUsage,
} from '@pagespace/db/schema/agent-dreams';
import { isOnPrem } from '@pagespace/lib/deployment-mode';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { errorLogFields } from '@pagespace/lib/logging/error-cause';
import { getDreamLockPool } from '@pagespace/db/db';
import { throwIfLockLost, withAdvisoryLock } from '@pagespace/db/advisory-lock';
import { AIMonitoring, discardUsageOutcome } from '@pagespace/lib/monitoring/ai-monitoring';
import { canUserEditPage } from '@pagespace/lib/permissions/permissions';
import { isDriveLead } from '@pagespace/lib/permissions/drive-relationship';
import { createAIProvider, isProviderError } from '@/lib/ai/core/provider-factory';
import { supportsTemperature } from '@/lib/ai/core/model-capabilities';
import { orgsReadableByModel } from '@/lib/ai/core/org-model-policy';
import { getDerivedPageOrgIds } from '@pagespace/lib/organizations/policy-reader';
import { reserveMemoryCall, type MemoryGateRefusal } from '@/lib/memory/memory-credit';
import { chooseDreamModel } from './dream-model';
import { FIRST_DREAM_LOOKBACK_MS, gatherDreamInputs, type DreamAgent } from './dream-gather';
import { buildConsolidatedMemory, groundLines, isGrounded } from './dream-memory-policy';
import { DREAM_SYSTEM_PROMPT, buildDreamUserMessage, dreamOutputSchema, MAX_DREAM_FOLLOW_UPS, type DreamOutput } from './dream-prompt';
import { renderJournalEntry } from './dream-journal-format';
import { localDateKey, localTimeLabel, resolveDreamTimeZone } from './dream-schedule';
import { readAgentMemory, writeAgentMemory, writeJournalEntry, type DreamWriteContext } from './dream-pages';
import { dreamWriteActor } from './dream-actor';
import { DREAM_CHECK_IN_TITLE, scheduleDreamCheckIns } from './dream-check-ins';

/** The model call's deadline, so one stuck provider call cannot hold an agent's dream lock indefinitely. */
export const DREAM_MODEL_DEADLINE_MS = 10 * 60 * 1000;

export type DreamSkipCode =
  | 'already_dreaming'
  | 'unavailable'
  | 'not_enabled'
  | 'not_found'
  | 'not_owner'
  | 'no_local_model'
  | 'model_unavailable'
  | 'model_not_allowed'
  | 'nothing_new'
  | 'credits';

export type DreamOutcome =
  | { status: 'succeeded'; dreamId: string; journalPageId: string; memoryPageId: string | null; followUps: AgentDreamFollowUp[] }
  | { status: 'skipped'; dreamId: string | null; code: DreamSkipCode; message: string; creditRefusal?: MemoryGateRefusal }
  | { status: 'failed'; dreamId: string; message: string };

/** What a dream calls the model with; a seam so tests can stand in for the provider. */
export type ResolveDreamProvider = typeof createAIProvider;

export interface DreamDeps {
  now: () => Date;
  resolveProvider: ResolveDreamProvider;
  onPrem: () => boolean;
}

const defaultDeps: DreamDeps = {
  now: () => new Date(),
  resolveProvider: createAIProvider,
  onPrem: isOnPrem,
};

const SKIP_MESSAGES: Record<DreamSkipCode, string> = {
  already_dreaming: 'A dream is already running for this agent.',
  unavailable: 'Dreams are unavailable for a moment. Try again shortly.',
  not_enabled: 'Dreaming is turned off for this agent.',
  not_found: 'This agent could not be found.',
  not_owner: 'Only the owner of this agent\'s drive can dream it.',
  no_local_model: 'No local AI model is configured for dreams on this server.',
  model_unavailable: 'The AI model for dreams is not available right now.',
  model_not_allowed: 'An organization whose content is in this agent\'s memory does not allow the AI model dreams use.',
  nothing_new: 'Nothing new to dream about since the last dream.',
  credits: 'There were not enough AI credits to dream.',
};

function creditMessage(reason: MemoryGateRefusal): string {
  return reason === 'tier_not_eligible'
    ? 'Dreams need a plan that includes Memory.'
    : SKIP_MESSAGES.credits;
}

interface LoadedAgent extends DreamAgent {
  ownerId: string;
  dreamEnabled: boolean;
  aiProvider: string | null;
  aiModel: string | null;
  ownerTimezone: string | null;
  ownerProvider: string | null;
  ownerModel: string | null;
}

/** The agent and its dream owner (the owner of its drive), or null when it is not a live AI agent. */
export async function loadDreamAgent(agentPageId: string): Promise<LoadedAgent | null> {
  const [row] = await db
    .select({
      id: pages.id,
      title: pages.title,
      type: pages.type,
      isTrashed: pages.isTrashed,
      driveId: pages.driveId,
      dreamEnabled: pages.dreamEnabled,
      userScopedAccess: pages.userScopedAccess,
      aiProvider: pages.aiProvider,
      aiModel: pages.aiModel,
      ownerId: drives.ownerId,
      driveTrashed: drives.isTrashed,
      builtinOwnerId: userBuiltinAgents.userId,
      ownerTimezone: users.timezone,
      ownerProvider: users.currentAiProvider,
      ownerModel: users.currentAiModel,
    })
    .from(pages)
    .innerJoin(drives, eq(drives.id, pages.driveId))
    .innerJoin(users, eq(users.id, drives.ownerId))
    .leftJoin(userBuiltinAgents, eq(userBuiltinAgents.pageId, pages.id))
    .where(eq(pages.id, agentPageId))
    .limit(1);
  if (!row || row.type !== 'AI_CHAT' || row.isTrashed || row.driveTrashed) return null;
  return {
    id: row.id,
    title: row.title,
    driveId: row.driveId,
    userScopedAccess: row.userScopedAccess,
    builtinOwnerId: row.builtinOwnerId ?? null,
    ownerId: row.ownerId,
    dreamEnabled: row.dreamEnabled,
    aiProvider: row.aiProvider,
    aiModel: row.aiModel,
    ownerTimezone: row.ownerTimezone,
    ownerProvider: row.ownerProvider,
    ownerModel: row.ownerModel,
  };
}

/**
 * Fail the agent's `running` rows. Called only while holding the agent's dream lock, which a live dream holds for its
 * whole run: a `running` row seen then belongs to a run that died with its connection (a crash or deploy), never to
 * one still in flight.
 */
async function failInterruptedDreams(agentPageId: string, now: Date): Promise<void> {
  await db
    .update(agentDreams)
    .set({ status: 'failed', finishedAt: now, error: 'The dream was interrupted before it finished.' })
    .where(and(
      eq(agentDreams.agentPageId, agentPageId),
      eq(agentDreams.status, 'running'),
    ));
}

function isUniqueViolation(error: unknown): boolean {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    if ((current as Error & { code?: unknown }).code === '23505') return true;
  }
  return false;
}

/** Claim the agent for one dream, or null when another dream holds it. */
async function claimDream(agent: LoadedAgent, trigger: AgentDreamTrigger, now: Date): Promise<{ id: string; windowStart: Date | null } | null> {
  await failInterruptedDreams(agent.id, now);
  const [lastSucceeded] = await db
    .select({ startedAt: agentDreams.startedAt })
    .from(agentDreams)
    .where(and(eq(agentDreams.agentPageId, agent.id), eq(agentDreams.status, 'succeeded')))
    .orderBy(desc(agentDreams.startedAt))
    .limit(1);
  const windowStart = lastSucceeded?.startedAt ?? null;
  try {
    const [row] = await db
      .insert(agentDreams)
      .values({ agentPageId: agent.id, userId: agent.ownerId, trigger, status: 'running', windowStart, startedAt: now })
      .returning({ id: agentDreams.id });
    return { id: row.id, windowStart };
  } catch (error) {
    if (isUniqueViolation(error)) return null;
    throw error;
  }
}

/** Settle this dream's row, only while it still holds the agent (a reaped run never overwrites its successor's). */
async function finish(
  dreamId: string,
  update: Partial<Pick<typeof agentDreams.$inferInsert, 'status' | 'error' | 'journalPageId' | 'memoryPageId' | 'usage' | 'followUps'>>,
  now: () => Date,
): Promise<void> {
  await db
    .update(agentDreams)
    .set({ ...update, finishedAt: now() })
    .where(and(eq(agentDreams.id, dreamId), eq(agentDreams.status, 'running')));
}

/** Thrown when this dream no longer holds the agent (its lock connection died, or its row was settled): it writes nothing more. */
class DreamClaimLostError extends Error {}

async function assertStillHolds(dreamId: string, signal: AbortSignal): Promise<void> {
  throwIfLockLost(signal, 'the next dream write');
  const [row] = await db.select({ status: agentDreams.status }).from(agentDreams).where(eq(agentDreams.id, dreamId)).limit(1);
  if (row?.status !== 'running') throw new DreamClaimLostError('the dream no longer holds the agent');
}

async function skip(dreamId: string, code: DreamSkipCode, deps: DreamDeps, message = SKIP_MESSAGES[code], creditRefusal?: MemoryGateRefusal): Promise<DreamOutcome> {
  await finish(dreamId, { status: 'skipped', error: message }, deps.now);
  return { status: 'skipped', dreamId, code, message, ...(creditRefusal && { creditRefusal }) };
}

function memoryNote(result: Awaited<ReturnType<typeof writeAgentMemory>>, entryCount: number, ungrounded: number, pruned: number): string {
  const details = [
    `${entryCount} entr${entryCount === 1 ? 'y' : 'ies'} kept`,
    ...(pruned > 0 ? [`${pruned} pruned to fit`] : []),
    ...(ungrounded > 0 ? [`${ungrounded} left out as not supported by the day's conversations`] : []),
  ].join(', ');
  if (result.written) return `${result.created ? 'Created' : 'Rewrote'} Agent Memory: ${details}.`;
  if (result.reason === 'edited_during_dream') return 'Agent Memory was edited during the dream, so it was left as you wrote it.';
  if (result.reason === 'unchanged') return 'Agent Memory is already up to date.';
  return 'Nothing durable to add to Agent Memory.';
}

/**
 * Run one dream for `agentPageId` now. `ownerId` must be the owner of the
 * agent's drive (the cron selects them; "Dream now" checks before calling).
 */
export async function runDream(
  input: {
    agentPageId: string;
    ownerId: string;
    trigger: AgentDreamTrigger;
    /** Called once this dream holds the agent (its row is `running`), before any model call: Dream now answers then. */
    onClaimed?: (dreamId: string) => void;
  },
  deps: DreamDeps = defaultDeps,
): Promise<DreamOutcome> {
  const agent = await loadDreamAgent(input.agentPageId);
  if (!agent) return { status: 'skipped', dreamId: null, code: 'not_found', message: SKIP_MESSAGES.not_found };
  if (!isDriveLead(input.ownerId, agent) || !(await canUserEditPage(dreamWriteActor(agent.ownerId, agent.driveId), agent.id))) {
    return { status: 'skipped', dreamId: null, code: 'not_owner', message: SKIP_MESSAGES.not_owner };
  }

  // Read when this dream starts, not when the cron listed it: an owner who turned dreaming off since is not dreamt.
  if (input.trigger === 'scheduled' && !agent.dreamEnabled) {
    return { status: 'skipped', dreamId: null, code: 'not_enabled', message: SKIP_MESSAGES.not_enabled };
  }

  // One dream per agent, and only while its run is alive: the run holds the agent's session advisory lock for its
  // whole life, on a connection from the dream-lock pool (never the shared advisory-lock pool chat sends use). A busy lock is a live dream; a free one means any `running` row left
  // behind died with its connection, so it is failed at once instead of after a guessed timeout.
  const locked = await withAdvisoryLock(getDreamLockPool(), `agent-dream:${agent.id}`, (lock) => dreamUnderLock(agent, input, deps, lock));
  if (locked.outcome === 'lock_busy') return { status: 'skipped', dreamId: null, code: 'already_dreaming', message: SKIP_MESSAGES.already_dreaming };
  if (locked.outcome === 'connection_error') {
    loggers.api.warn('Dream not started: the dream lock could not be taken', { agentPageId: agent.id, ...errorLogFields(locked.error) });
    return { status: 'skipped', dreamId: null, code: 'unavailable', message: SKIP_MESSAGES.unavailable };
  }
  return locked.result;
}

async function dreamUnderLock(
  agent: LoadedAgent,
  input: { agentPageId: string; ownerId: string; trigger: AgentDreamTrigger; onClaimed?: (dreamId: string) => void },
  deps: DreamDeps,
  lock: AbortSignal,
): Promise<DreamOutcome> {
  const startedAt = deps.now();
  const claim = await claimDream(agent, input.trigger, startedAt);
  if (!claim) return { status: 'skipped', dreamId: null, code: 'already_dreaming', message: SKIP_MESSAGES.already_dreaming };
  const dreamId = claim.id;
  input.onClaimed?.(dreamId);

  try {
    const choice = chooseDreamModel({
      onPrem: deps.onPrem(),
      agent: { provider: agent.aiProvider, model: agent.aiModel },
      owner: { provider: agent.ownerProvider, model: agent.ownerModel },
    });
    if (!choice.ok) {
      loggers.api.info('Dream skipped: no local model configured on-prem', { agentPageId: agent.id, dreamId });
      return await skip(dreamId, 'no_local_model', deps);
    }

    const since = claim.windowStart ?? new Date(startedAt.getTime() - FIRST_DREAM_LOOKBACK_MS);
    const inputs = await gatherDreamInputs({ agent, ownerId: agent.ownerId, since, model: { provider: choice.provider, modelId: choice.model } });
    if (inputs.conversationCount === 0) return await skip(dreamId, 'nothing_new', deps);

    // The current Agent Memory is an input too, and an earlier dream may have written org content into it
    // (D-OW-62): its orgs join this dream's provenance, its key decision, and its model-policy check.
    const memoryRead = await readAgentMemory(agent.id);
    const memoryOrgIds = memoryRead.pageId ? (await getDerivedPageOrgIds([memoryRead.pageId])).get(memoryRead.pageId) ?? [] : [];
    if (memoryOrgIds.length > 0) {
      const allowed = new Set(await orgsReadableByModel({ provider: choice.provider, modelId: choice.model }, memoryOrgIds));
      if (memoryOrgIds.some((orgId) => !allowed.has(orgId))) {
        loggers.api.info('Dream skipped: an org in Agent Memory does not allow the dream model', { agentPageId: agent.id, dreamId });
        return await skip(dreamId, 'model_not_allowed', deps);
      }
    }
    const orgIds = [...new Set([...inputs.orgIds, ...memoryOrgIds])].sort();

    const providerResult = await deps.resolveProvider(
      agent.ownerId,
      { selectedProvider: choice.provider, selectedModel: choice.model },
      { driveId: null, keyOnlyContent: { orgIds: [...new Set([...orgIds, ...inputs.keyContentOrgIds])].sort() } },
    );
    if (isProviderError(providerResult)) {
      loggers.api.warn('Dream skipped: provider unavailable', { agentPageId: agent.id, dreamId, error: providerResult.error });
      return await skip(dreamId, 'model_unavailable', deps);
    }

    const timeZone = resolveDreamTimeZone(agent.ownerTimezone);
    const localDate = localDateKey(startedAt, timeZone);
    const userMessage = buildDreamUserMessage({
      localDate,
      agentTitle: agent.title,
      currentMemory: memoryRead.content,
      conversations: inputs.conversationsText,
      activity: inputs.activityText,
    });

    // SPEND-1: reserve before the model. Refused: nothing ran, nothing is charged.
    const reservation = await reserveMemoryCall(agent.ownerId, {
      provider: providerResult.provider,
      model: providerResult.modelName,
      keySource: providerResult.keySource,
      inputChars: DREAM_SYSTEM_PROMPT.length + userMessage.length,
    });
    if (!reservation.allowed) {
      loggers.api.info('Dream skipped: credit gate refused', { agentPageId: agent.id, dreamId, reason: reservation.reason });
      return await skip(dreamId, 'credits', deps, creditMessage(reservation.reason), reservation.reason);
    }

    let output: DreamOutput;
    let usage: AgentDreamUsage;
    try {
      const result = await generateObject({
        model: providerResult.model,
        schema: dreamOutputSchema,
        system: DREAM_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: userMessage }],
        // Only send temperature where the model accepts it: OpenRouter routes with
        // require_parameters, so an unsupported parameter rejects the whole request.
        ...(await supportsTemperature(providerResult.modelName, providerResult.provider) ? { temperature: 0.3 } : {}),
        maxRetries: 2,
        abortSignal: AbortSignal.timeout(DREAM_MODEL_DEADLINE_MS),
      });
      output = result.object;
      usage = {
        provider: providerResult.provider,
        model: providerResult.modelName,
        calls: 1,
        inputTokens: result.usage?.inputTokens ?? 0,
        outputTokens: result.usage?.outputTokens ?? 0,
      };
      discardUsageOutcome(AIMonitoring.trackUsage({
        keySource: providerResult.keySource,
        userId: agent.ownerId,
        provider: providerResult.provider,
        model: providerResult.modelName,
        source: 'dream',
        holdId: reservation.holdId,
        walletId: reservation.walletId,
        inputTokens: result.usage?.inputTokens,
        outputTokens: result.usage?.outputTokens,
        totalTokens: result.usage ? (result.usage.inputTokens ?? 0) + (result.usage.outputTokens ?? 0) : undefined,
        success: true,
        metadata: { feature: 'agent_dream', agentPageId: agent.id, dreamId, trigger: input.trigger },
      }));
    } catch (error) {
      reservation.release();
      throw error;
    }

    await assertStillHolds(dreamId, lock);
    // D-OW-62: provenance first, then the pages that restate it.
    await db.update(agentDreams).set({ orgIds, usage }).where(eq(agentDreams.id, dreamId));

    const corpus = `${memoryRead.content}\n${userMessage}`;
    const memory = buildConsolidatedMemory(output.memory.sections, corpus);
    const followUps = output.followUps
      .slice(0, MAX_DREAM_FOLLOW_UPS)
      .map((followUp) => ({ topic: followUp.topic.trim(), reason: followUp.reason.trim() }))
      .filter((followUp) => isGrounded(`${followUp.topic} ${followUp.reason}`, corpus));

    const write: DreamWriteContext = {
      agentId: agent.id,
      agentDriveId: agent.driveId,
      ownerId: agent.ownerId,
      dreamId,
      provider: providerResult.provider,
      model: providerResult.modelName,
      recordPage: async (kind, pageId) => {
        await db.update(agentDreams)
          .set(kind === 'memory' ? { memoryPageId: pageId } : { journalPageId: pageId })
          .where(eq(agentDreams.id, dreamId));
      },
    };
    await assertStillHolds(dreamId, lock);
    // A memory with nothing durable left is not written over one that has content.
    const memoryResult = memory.entryCount === 0 && memoryRead.content.trim()
      ? { written: false as const, pageId: memoryRead.pageId, reason: 'empty' as const }
      : await writeAgentMemory(write, memory.markdown, memoryRead);

    await assertStillHolds(dreamId, lock);
    // SLP-3.5: each follow-up becomes a 09:00 check-in in the agent's "Dream check-ins" conversation.
    const checkIns = await scheduleDreamCheckIns({
      dreamId,
      agentPageId: agent.id,
      agentDriveId: agent.driveId,
      ownerId: agent.ownerId,
      timeZone,
      followUps,
      now: startedAt,
    });

    await assertStillHolds(dreamId, lock);
    const groundedJournal = (lines: readonly string[]) => groundLines(lines.map((line) => line.trim()).filter(Boolean), corpus).kept;
    const journalPageId = await writeJournalEntry(write, localDate, renderJournalEntry({
      localDate,
      localTime: localTimeLabel(startedAt, timeZone),
      timeZone,
      conversationCount: inputs.conversationCount,
      activityCount: inputs.activityCount,
      whatHappened: groundedJournal(output.journal.whatHappened),
      patterns: groundedJournal(output.journal.patterns),
      openThreads: groundedJournal(output.journal.openThreads),
      followUps: checkIns.followUps,
      memoryNote: memoryNote(memoryResult, memory.entryCount, memory.ungrounded.length, memory.prunedForCap),
      followUpNote: checkIns.fireAt
        ? `Check-ins at ${localTimeLabel(checkIns.fireAt, timeZone)} on ${localDateKey(checkIns.fireAt, timeZone)} in the "${DREAM_CHECK_IN_TITLE}" conversation. The agent will message you only if one still matters.`
        : undefined,
    }));

    await finish(dreamId, {
      status: 'succeeded',
      error: null,
      journalPageId,
      memoryPageId: memoryResult.pageId,
      followUps: checkIns.followUps,
    }, deps.now);
    loggers.api.info('Dream complete', {
      agentPageId: agent.id,
      dreamId,
      trigger: input.trigger,
      conversations: inputs.conversationCount,
      activity: inputs.activityCount,
      memoryEntries: memory.entryCount,
      ungrounded: memory.ungrounded.length,
      followUps: followUps.length,
      checkIns: checkIns.followUps.filter((followUp) => followUp.wakeupId).length,
    });
    return { status: 'succeeded', dreamId, journalPageId, memoryPageId: memoryResult.pageId, followUps: checkIns.followUps };
  } catch (error) {
    loggers.api.error('Dream failed', { agentPageId: agent.id, dreamId, ...errorLogFields(error) });
    await finish(dreamId, { status: 'failed', error: 'The dream could not be completed.' }, deps.now).catch(() => undefined);
    return { status: 'failed', dreamId, message: 'The dream could not be completed.' };
  }
}
