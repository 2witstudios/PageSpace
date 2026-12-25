import { after } from 'next/server';
import {
  buildModelContext,
  type CompactionMessage,
  type CompactionPlan,
  type CompactionState,
} from '@pagespace/lib/ai/context-window';
import { estimateTokens } from '@pagespace/lib/monitoring/ai-context-calculator';
import type { SpendTarget } from '@pagespace/lib/billing/spend-target';
import { canUseCompaction } from './compaction-gating';
import { getState, type CompactionScope, type CompactionStateRow } from './compaction-repository';
import { runCompaction } from './compaction-service';
import type { RunCompactionParams } from './compaction-service';

export interface PrepareConversationContextParams {
  conversationId: string;
  source: 'page' | 'global';
  pageId?: string | null;
  /** The chat's summary as {@link readSummaryBeforeHistory} found it, before `messages` were loaded. */
  summaryState: CompactionStateRow | null;
  messages: CompactionMessage[];
  /** Whether the turn's model may be shown the chat's summary. Asked only when there is one; absent, it may. */
  maySeeSummary?: () => Promise<boolean>;
  model: string;
  /** A summary of this chat is written by the turn's own model (RunCompactionParams.turnModelOnly). */
  turnModelOnly?: boolean;
  provider: string;
  systemPrompt?: string;
  tools?: Record<string, unknown>;
  user: { id: string; role?: string | null } | null | undefined;
  /**
   * Where the turn spends (SPEND-1), with the source its gate resolved pinned. A compaction
   * this turn schedules is gated and reserved on this same target before its own model call
   * (see runCompaction), so it spends where the turn spent or not at all.
   */
  spend: SpendTarget;
  /**
   * BYOK (ADR 0009): whose key the turn runs on, and the drives whose content it carries beyond the spend drive. The
   * compaction of a turn on PageSpace's key stays there (its transcript may hold an org's content, I10, even before
   * the turn's own usage row is written); one on the person's key decides on the same drives the turn did.
   */
  keySource?: 'managed' | 'user_key';
  contentDriveIds?: readonly string[];
}

export interface PreparedContext {
  messages: CompactionMessage[];
  /** The chat's summary was left out: the turn's model may not be shown it. */
  summaryWithheld?: boolean;
  /** Schedule compaction via after() — suitable for top-level route handlers. */
  scheduleCompaction: () => void;
  /**
   * Pending compaction params ready to pass directly to runCompaction().
   * Null when no compaction is needed or the user is not eligible.
   * Use this instead of scheduleCompaction() in tool-execution contexts
   * where after() from next/server is unavailable.
   */
  pendingCompaction: RunCompactionParams | null;
  /**
   * The provider refused this turn's context as longer than the model's window (CHAT-7):
   * plan a compaction of everything before the active turn — whatever the thresholds say,
   * since our estimate evidently fell short — and run it NOW rather than after the response,
   * so the person's next turn starts from a summary. Same spend target and key source as the
   * turn (ADR 0009). Runs at most once per turn, and makes a later scheduleCompaction() a
   * no-op, so one turn never pays for two compactions. Safe to call from inside the stream:
   * it needs no request scope. Returns whether a compaction started — false when there is
   * nothing before the active turn to summarise, or the caller is not eligible.
   */
  scheduleOverflowCompaction: (info?: { reportedLimitTokens?: number }) => boolean;
}

/** In place of a summary this turn may not show, because of its model or of how the person is signed in. It stands where the condensed history would. */
export const SUMMARY_NOT_SHOWN = "Earlier messages of this conversation are missing here: their summary isn't available on this turn.";

/**
 * Read a chat's summary for a turn. Call it BEFORE loading the chat's messages.
 *
 * Every edit or removal of a message raises the summary's version, and a compaction only stores its result over the version read
 * here. Read first, a message changed at any later moment makes that write lose. Read after the messages, the version
 * would already count a change the messages don't have.
 *
 * Scoped: a reused or colliding conversation id never attaches another source's (or page's) summary.
 */
export async function readSummaryBeforeHistory(
  conversationId: string,
  scope: CompactionScope,
  user: PrepareConversationContextParams['user'],
): Promise<CompactionStateRow | null> {
  return canUseCompaction(user) ? getState(conversationId, scope) : null;
}

export async function prepareConversationContext(
  params: PrepareConversationContextParams
): Promise<PreparedContext> {
  const {
    conversationId,
    source,
    pageId,
    summaryState,
    messages,
    maySeeSummary,
    model,
    turnModelOnly,
    provider,
    systemPrompt,
    tools,
    user,
    spend,
    keySource,
    contentDriveIds,
  } = params;

  const noop = () => undefined;

  // Gate: non-admin users get exact legacy behavior
  if (!canUseCompaction(user)) {
    return { messages, scheduleCompaction: noop, pendingCompaction: null, scheduleOverflowCompaction: () => false };
  }

  const summaryWithheld = Boolean(summaryState?.summary && maySeeSummary && !(await maySeeSummary()));
  const compaction: CompactionState | null = summaryState
    ? {
        summaryVersion: summaryState.summaryVersion,
        compactedUpToMessageId: summaryState.compactedUpToMessageId,
        compactedUpToCreatedAt: summaryState.compactedUpToCreatedAt,
        summary: summaryWithheld ? SUMMARY_NOT_SHOWN : summaryState.summary,
        summaryTokens: summaryWithheld ? estimateTokens(SUMMARY_NOT_SHOWN) : summaryState.summaryTokens,
        lastCompactedAt: summaryState.lastCompactedAt,
        summarizerModel: summaryState.summarizerModel,
      }
    : null;

  const systemPromptTokens = systemPrompt ? estimateTokens(systemPrompt) : 0;
  // JSON.stringify strips function properties (execute closures), so this estimates
  // only the schema/description payload — which is exactly what the model receives.
  const toolTokens = tools ? estimateTokens(JSON.stringify(tools)) : 0;

  const contextParams = { messages, compaction, model, provider, systemPromptTokens, toolTokens };
  const result = buildModelContext(contextParams);

  const contextMessages: CompactionMessage[] = result.summaryMessage
    ? [result.summaryMessage, ...result.tailMessages]
    : result.tailMessages;

  const compactionParams = (plan: CompactionPlan | null): RunCompactionParams | null =>
    plan && user?.id
      ? {
          conversationId,
          source,
          pageId: pageId ?? null,
          userId: user.id,
          provider,
          model,
          ...(turnModelOnly && { turnModelOnly }),
          plan,
          spend,
          ...(keySource ? { turnKeySource: keySource } : {}),
          ...(contentDriveIds && contentDriveIds.length > 0 ? { contentDriveIds } : {}),
        }
      : null;

  const pendingCompaction = compactionParams(result.compactionPlan);
  // One compaction per turn, whichever path starts it first.
  let compactionStarted = false;

  const scheduleCompaction = (): void => {
    if (!pendingCompaction || compactionStarted) return;
    compactionStarted = true;
    const params = pendingCompaction;
    after(() => runCompaction(params));
  };

  const scheduleOverflowCompaction: PreparedContext['scheduleOverflowCompaction'] = (info) => {
    if (compactionStarted) return false;
    const forced = buildModelContext({
      ...contextParams,
      forceHardCut: true,
      contextWindowOverride: info?.reportedLimitTokens,
    });
    const params = compactionParams(forced.compactionPlan);
    if (!params) return false;
    compactionStarted = true;
    // runCompaction never throws: every failure is caught and logged inside it. The conversation
    // no longer fits, so the ordinary 60s gap between compactions does not hold this one back.
    void runCompaction({ ...params, bypassCooldown: true });
    return true;
  };

  return { messages: contextMessages, summaryWithheld, scheduleCompaction, pendingCompaction, scheduleOverflowCompaction };
}
