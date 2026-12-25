import { resolvePresentationHost } from './presentation-host';
/**
 * The GLOBAL-ASSISTANT chat turn — the second of the two strategies behind the
 * single chat pipeline (`handle-chat-turn.ts`).
 *
 * Moved here verbatim from `app/api/ai/global/[id]/messages/route.ts`'s POST
 * body (epic "Agent-Session Single Source of Truth", Phase 5 — chat route
 * consolidation). Its prologue (browser-session header, auth, the 25MB body
 * guard, the JSON parse) now runs one frame earlier, in the shared entry, and
 * arrives as `ctx`; nothing else about the turn changed.
 *
 * Why this is still a strategy of its own rather than a merged function: the
 * divergence table in `handle-chat-turn.ts`.
 */

import { canUserViewPage } from '@pagespace/lib/permissions/permissions';
import { NextResponse } from 'next/server';
import { streamText, stepCountIs, hasToolCall, UIMessage, createUIMessageStream, type ToolSet } from 'ai';
import type { convertToModelMessages } from 'ai';
import { finishTool, FINISH_TOOL_NAME } from '@/lib/ai/tools/finish-tool';
import { finishWithReply } from '@/lib/ai/core/final-reply';
import { askUserTools } from '@/lib/ai/tools/ask-user-tools';
import { notifyUserTools } from '@/lib/ai/tools/notify-user-tools';
import { withEnvApprovalTool } from '@/lib/ai/core/local-env-binding';
import { resolveMessageId } from '@/lib/ai/streams/resolveMessageId';
import { readAgentDispatchDepth } from '@/lib/ai/core/agent-dispatch-depth';
import { buildActivePlanPrompt, canViewAssistantPlanPage, getActivePlan } from '@/lib/ai/core/plan-binding';
import {
  applyAskUserResultsToGlobalMessage,
  dismissPendingAskUserForGlobalConversation,
} from '@/lib/ai/core/ask-user-resume';
import { mergeToolSets } from '@/lib/ai/core/tool-utils';
import { requiresProSubscription, createSubscriptionRequiredResponse, createAdminRestrictedResponse } from '@/lib/subscription/rate-limit-middleware';
import { resolveProviderModel } from '@/lib/ai/core/ai-providers-config';
import { MAX_CHAT_INFLIGHT } from '@pagespace/lib/billing/credit-pricing';
import { canConsumeAI } from '@pagespace/lib/billing/credit-gate';
import { conversationSpend } from '@pagespace/lib/billing/spend-target';
import { UNGATED_TURN_CREDIT, personalTurnTiers, turnCreditAfterGate, type TurnCredit } from './turn-credit';
import { writeTurnPreamble } from './turn-preamble';
import { isMeteringExempt } from '@pagespace/lib/ai/model-defaults';
import { resolveModelKeySource, type ModelKeyDecision, type ModelKeySource } from '@/lib/ai/core/model-key-source';
import { decideTurnKey, markManagedTurn } from './turn-key';
import { estimateChatHoldCentsForModel } from '@pagespace/lib/monitoring/chat-pricing';
import { releaseHold } from '@pagespace/lib/billing/credit-consume';
import { creditGateErrorResponse } from '@/lib/subscription/credit-gate-response';
import { broadcastChatUserMessage } from '@/lib/websocket';
import { broadcastGlobalConversationAdded } from '@/lib/websocket/socket-utils';
import { type StreamLifecycleHandle } from '@/lib/ai/core/stream-lifecycle';
import { pumpAndRespond, type TurnTimer } from '@/lib/ai/chat-pipeline/pump-and-respond';
import { findStandingReply, standingReplyResponse, startChatGeneration } from './start-chat-generation';
import { takeOverConversationStreams } from '@/lib/ai/core/stream-takeover';
import { startGenerationExclusive } from '@/lib/ai/core/start-generation-exclusive';
import { globalChannelId } from '@pagespace/lib/ai/global-channel-id';
import { getAllowedDriveIds, authSessionIdOf, isDriveScopedPrincipal, type AuthResult } from '@/lib/auth';
import { buildAssistantContext, selectAssistantTools } from '@/lib/ai/chat-pipeline/assistant-surface';
import { createAIProvider, updateUserProviderSettings, createProviderErrorResponse, isProviderError, type ProviderRequest } from '@/lib/ai/core/provider-factory';
import { toolModelContext } from '@/lib/ai/core/tool-model-context';
import { commandsForModel } from '@/lib/ai/core/command-model-policy';
import { extractMessageContent, extractToolCalls, extractToolResults, convertGlobalAssistantMessageToUIMessage } from '@/lib/ai/core/message-utils';
import { messageRepository } from '@/lib/repositories/message-repository';
import { turnActorDisplayName } from '@/lib/repositories/message-authors';
import { buildAssistantPersistencePayload } from '@/lib/ai/core/persistAssistantParts';
import { capToolPartOutputs } from '@/lib/ai/core/persisted-tool-output';
import { planAnsweredMessagePrompts } from './answered-message-prompts';
import {
  isSoloBuiltinCommand,
  type CommandExecutionPlan,
} from '@/lib/ai/core/command-processor';
import { respondWithHelpAnswer } from '@/lib/ai/core/help-responder';
import { buildNonCoreToolNamesPrompt } from '@/lib/ai/core/system-prompt';
import { resolveSandboxToolEligibilityForConversation } from '@/lib/ai/core/sandbox-tool-eligibility';
import { getModelCapabilities, DEFAULT_IMAGE_MODEL } from '@/lib/ai/core/model-capabilities';
import { convertMCPToolsToAISDKSchemas, parseMCPToolName, sanitizeToolNamesForProvider } from '@/lib/ai/core/mcp-tool-converter';
import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { createId } from '@paralleldrive/cuid2';
import { getMCPBridge } from '@/lib/mcp';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { maskIdentifier } from '@/lib/logging/mask';
import type { MCPTool } from '@/types/mcp';
import type { ContextRef } from '@/lib/ai/shared/buildContextRef';
import { AIMonitoring } from '@pagespace/lib/monitoring/ai-monitoring';
import { calculateTotalContextSize, getContextWindowSize } from '@pagespace/lib/monitoring/ai-context-calculator';
import {
  attachStreamFinisher,
  createStreamAbortController,
  removeStream,
} from '@/lib/ai/core/stream-abort-registry';
import { runAgentWithRetry, AGENT_MAX_STEPS, agentRunSucceeded, createStreamErrorHandler, isRunAborted, type RunAgentWithRetryResult } from '@/lib/ai/core/run-agent-with-retry';
import { agentRunBillingFields } from '@/lib/ai/core/agent-run-billing';
import { resolveGenerationAdmission } from '@/lib/ai/core/generation-admission';
import { makeOnStepFinishHandler } from '@/lib/ai/core/step-finish-handler';
import { resolveAssistantLocation } from '@/lib/ai/core/assistant-location';
import { validateUserMessageFileParts, hasFileParts } from '@/lib/ai/core/validate-image-parts';
import { userMessageSaveRefusal, userMessageSource, type DeliveredMessageSource } from './user-message-save-refusal';
import { newUserMessageOf, type TurnIntent } from './turn-request';
import { readRegenerateTarget, supersedeForRegenerate, visionRefusalFor } from './regenerate-turn';
import { hasVisionCapability, getToolMediaCapabilities } from '@/lib/ai/core/model-capabilities';
import { guardToolResultMedia } from '@/lib/ai/tools/tool-media-guard';
import { buildBuiltinSkillCatalog } from '@/lib/ai/core/skill-catalog';
import { startTurnSkills } from './turn-skills';
import {
  buildAgentSystemPrompt,
  withCacheBreakpoints,
  withSystemCacheBreakpoint,
} from '@/lib/ai/core/prompt-assembly';
import { readSummaryBeforeHistory, prepareHistoryForModel, finishModelRequest, agentLoopPrepareStep, cacheBoundaryFor } from '@/lib/ai/core/context-assembly';
import { ConversationOwnershipError, ConversationHistoryDeletedError } from '@/lib/repositories/conversation-id';
import { resolveOrCreateConversation } from '@/lib/repositories/resolve-or-create-conversation';
import { deriveConversationTitle } from '@/lib/repositories/derive-conversation-title';
import { globalUrlConversationId } from './imago-page-turn';
import { globalConversationRepository } from '@/lib/repositories/global-conversation-repository';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { repairDeferredToolCall } from '@/lib/ai/tools/execute-tool-envelope';
import { callerOf, countCreated, countNotCreated, SERVICE_CALLER } from '@/lib/monitoring/conversation-use';


/**
 * Everything the shared entry (`handle-chat-turn.ts`) already resolved, handed
 * to this strategy so no header is re-read and no body re-parsed.
 */
export interface GlobalChatTurnContext {
  request: Request;
  /**
   * The authenticated principal. Session-only, on BOTH surfaces: the
   * `/api/ai/global/...` URL authenticates session-only as it always did, and
   * the entry refuses to route an MCP principal into this strategy from the
   * `/api/ai/chat` surface (see `handle-chat-turn.ts`) — an MCP token has never
   * been able to drive the global assistant and still cannot.
   */
  auth: AuthResult;
  browserSessionId: string;
  /** The parsed JSON body, narrowed by this strategy to `GlobalChatRequestBody`. */
  body: unknown;
  /**
   * The turn this request asks for, resolved by the entry from `turn` or legacy `messages[]`
   * (`turn-request.ts`). The ONLY source of the new message, the ask_user answers, or the
   * message to regenerate — this strategy never reads the request's message array (CHAT-2).
   */
  intent: TurnIntent;
  /**
   * The `[id]` URL segment when the caller came in through the global URL —
   * the fallback for callers that send no `conversationId` in the body. Absent
   * on the `/api/ai/chat` surface, where the body is the only source.
   */
  urlConversationId?: string;
  /** Time-to-first-token instrumentation, started when the request arrived. */
  timer: TurnTimer;
  /**
   * BYOK (ADR 0009): set on a dispatched worker's turn — the key its dispatching model run was on. On PageSpace's key
   * the turn stays there (the message may carry an org's content); on the person's key it must run there too, or it
   * is refused (its answer goes back to that run).
   */
  callerKeySource?: 'managed' | 'user_key';
  /**
   * The trusted authoring source of this turn's user message (`messages.source`). Set ONLY by a server-side caller
   * that authenticated by other means — the signed agent-dispatch hop, for an agent's message or wakeup — and never read from a
   * request body, so a browser cannot label its own message.
   */
  messageSource?: DeliveredMessageSource;
}



/**
 * The body `POST /api/ai/global/[id]/messages` accepts. Unchanged — written out
 * as a type only because the shared entry now parses the JSON and this strategy
 * narrows what it was handed.
 */
interface GlobalChatRequestBody {
  // `turn` / legacy `messages[]` are read by the entry, once, into `ctx.intent`.
  /**
   * The client's current identity state. It — not the URL segment — determines
   * where the message lands; the segment is only a fallback for callers that
   * don't send one.
   */
  conversationId?: string;
  selectedProvider?: string;
  selectedModel?: string;
  /**
   * Where the person is, as a reference the SERVER resolves and permission-checks. The only way a
   * global-assistant turn is inside a drive: without it the turn has no drive (SPEND-8).
   */
  contextRef?: ContextRef;
  presentation?: unknown;
  isReadOnly?: boolean;
  webSearchEnabled?: boolean;
  imageGenEnabled?: boolean;
  showPageTree?: boolean;
  mcpTools?: MCPTool[];
}

export async function runGlobalChatTurn(ctx: GlobalChatTurnContext): Promise<Response> {
  const startTime = Date.now();
  const turnTimer = ctx.timer;
  let lifecycle: StreamLifecycleHandle | undefined;
  let activeStreamId: string | undefined;
  // Set once the assistant placeholder row has received a terminal write (onFinish). The outer
  // catch's best-effort cleanup below must not fire once this is true — it would otherwise
  // downgrade an already-'complete'/'interrupted' row if something threw AFTER a successful
  // persist but before the response was returned. See Server Stream Durability epic PR 2 —
  // Codex review: a stream stopped before any content must not leave the placeholder stuck at
  // 'streaming' forever (excluded from reads, 409s on edit/delete).
  let assistantMessagePersisted = false;
  // Mirrors {conversationId, serverAssistantMessageId, userId} once all three are known
  // (inside the main try, so the originals stay block-scoped `const`s) — purely so the outer
  // catch's best-effort cleanup can reach them without a wider hoist of variables used in
  // dozens of places below.
  let cleanupContext: { conversationId: string; serverAssistantMessageId: string; userId: string } | undefined;
  // Hoisted (assigned right after header validation below) so the terminal
  // save helper can stamp the repository's events with the originating pane.
  let browserSessionId = '';
  // The credit-gate reservation for this request, released when usage is billed.
  let holdId: string | undefined;
  // What the gate named: the wallet, the source and the funding tier (see turn-credit).
  let credit: TurnCredit = UNGATED_TURN_CREDIT;
  // BYOK (ADR 0009): whose key the turn runs on, decided once for the gate, the provider and billing.
  let assistantKeySource: ModelKeySource = 'managed';
  // Becomes true once the stream owns the hold (its onFinish will release it via
  // trackUsage). Until then, any early return/throw below must release the hold so a
  // pre-generation exit (auth/permission/provider/save failure) doesn't strand the
  // reservation against the user's balance + in-flight cap until the cron sweeps it.
  let holdHandedOff = false;
  // The SAME atomic re-check the user's own message write uses (this
  // route's own earlier `db.transaction` around the FIRST message), applied
  // here too: that lock only covers the moment the user's message was
  // persisted, and model generation between then and a TERMINAL write can
  // run for seconds — plenty of room for a History delete (permitted the
  // whole time; nothing else in this route blocks it mid-generation) to
  // land in between. Without this, the assistant's reply persists as an
  // ACTIVE message beneath a conversation already excluded from every
  // session listing — generation the user cancelled by deleting the
  // conversation, answered into a transcript they can no longer reach
  // (review finding — chatgpt-codex-connector on PR #2299, filed against
  // the page-agent chat route's identical gap; the same class of bug here
  // too). A deleted conversation silently drops the reply rather than
  // persisting it as orphaned; the provider call itself already happened
  // and is billed/tracked independently via the usual trackUsage path,
  // which this does not touch — only what gets WRITTEN to the (now-gone)
  // conversation's transcript. One shared choke point (all 3 terminal-write
  // sites below route through it) rather than three separate re-checks.
  const saveTerminalGlobalAssistantMessage = async (
    args: Omit<Parameters<typeof messageRepository.saveGlobalMessage>[0], 'beforeSave' | 'triggeredBy'>,
  ): Promise<boolean> => {
    const { saved } = await messageRepository.saveGlobalMessage({
      ...args,
      triggeredBy: { userId: args.userId, browserSessionId },
      beforeSave: async (tx) => {
        const [row] = await tx
          .select({ isActive: conversations.isActive })
          .from(conversations)
          .where(eq(conversations.id, args.conversationId))
          .for('update')
          .limit(1);
        return row?.isActive === true;
      },
    });
    // A terminal `messages` row for this generation now exists, so its raw frames have stopped
    // being the only copy of the reply. This ARMS the frame log's release rather than
    // performing it — see the identical gate in page-chat-turn.ts, and
    // `confirmTerminalWrite`'s docblock for why the first terminal write of a turn is the
    // wrong moment to delete.
    if (saved && args.role === 'assistant') lifecycle?.confirmTerminalWrite(args.messageId);
    return saved;
  };
  try {
    loggers.api.debug('Global Assistant Chat API: Starting request processing', {});

    // The browser-session header, authentication, the 25MB body guard and the
    // JSON parse all ran ONE FRAME EARLIER, in the shared entry both URL
    // surfaces call (`handle-chat-turn.ts`) — same checks, same order, same
    // responses; they arrive here already done rather than being repeated.
    const { request, auth } = ctx;
    browserSessionId = ctx.browserSessionId;
    const userId = auth.userId;
    // Who drives this global turn (D-OW-45): the request's credential and its ceremony evidence, asked by every
    // org sign-in policy (SEC-2/3) the turn's reads and tools meet.
    const driver = actorFromAuth(auth);
    const urlConversationId = ctx.urlConversationId;
    loggers.api.debug('Global Assistant Chat API: Authentication successful', { userId });

    // Agent-dispatch depth (spawn_session/send_session): a worker's turn rides
    // this same route; the header carries the chain depth across the HTTP hop
    // so the depth cap still terminates A→B→C. Safe untrusted — forging it low
    // is the default, forging it high only restricts the forger.
    const agentDispatchDepth = readAgentDispatchDepth(request.headers);

    // The parsed body, narrowed to the shape this strategy reads. The entry
    // hands it over as raw JSON; `GlobalChatRequestBody` is the same field set
    // the destructure below always declared.
    const requestBody = ctx.body as GlobalChatRequestBody;
    const { intent } = ctx;

    // The URL segment is baked into useChat's transport at construction and
    // never updates thereafter (its Chat instance is deliberately kept alive
    // across conversation switches to avoid clobbering messages — see
    // chat-config.ts). The body's conversationId reflects the client's
    // current identity state and is what determines where this message
    // actually lands; the URL segment is only a fallback for callers that
    // don't send one.
    //
    // `urlConversationId` is absent on the `/api/ai/chat` surface (there is no
    // segment to fall back to), where the body is therefore the only source —
    // and the entry only routes a turn here once that body id resolved to a
    // real global conversation, so the empty-string fallback is unreachable
    // from that direction. Kept rather than asserted because the fallback's
    // job on the global URL is unchanged.
    const conversationId = globalUrlConversationId(requestBody, urlConversationId);

    loggers.api.debug('Global Assistant Chat API: Request body received', {
      turnKind: intent.kind,
      conversationId,
      selectedProvider: requestBody.selectedProvider,
      selectedModel: requestBody.selectedModel,
      hasContextRef: !!requestBody.contextRef
    });

    const {
      selectedProvider,
      selectedModel,
      contextRef,
      isReadOnly,
      webSearchEnabled,
      imageGenEnabled,
      showPageTree,
      mcpTools
    } = requestBody;

    // The client-computed `locationContext` body is gone (full cutover): a turn inside a drive
    // names it by `contextRef`, which the server resolves. A body still carrying the old field
    // claims a drive the server cannot verify, so it is refused rather than run as a no-drive
    // turn on the person's own credits (SPEND-8 is only for a turn with NO drive).
    if ('locationContext' in (ctx.body as object)) {
      return NextResponse.json({ error: 'locationContext is no longer accepted; send contextRef' }, { status: 400 });
    }

    loggers.api.debug('Global Assistant Chat API: Validation passed', { turnKind: intent.kind, conversationId });

    // Server-resolved (and permission-checked) from contextRef — a contextRef pointing at a
    // page/drive the caller cannot view resolves to null here rather than trusting whatever the
    // client claimed. No contextRef: no location, no drive. The turn itself was validated by
    // the entry, so an invalid request never reaches this DB round-trip.
    const { location: locationContext, requestedLocation, excludedDriveIds } = await resolveAssistantLocation(auth, contextRef, (denied) => {
      auditRequest(request, {
        eventType: 'authz.access.denied',
        userId,
        resourceType: denied.routeType === 'drive' ? 'drive' : 'page',
        resourceId: denied.routeType === 'drive' ? denied.driveId : denied.pageId,
        details: { reason: 'context_ref_denied', method: 'POST', conversationId },
        riskScore: 0.3,
      });
    });

    // The NEW user message this turn carries, if any — only a `user_message` turn has one. A
    // regenerate re-answers a message that is already saved; a tool_answer carries none.
    const userMessage = newUserMessageOf(intent);

    // The same message sent again (IMX-3.65): name the reply it already has, before the gate
    // reserves anything. The conversation is resolved only after the gate, so its owner is
    // checked here; anyone else goes on to the 404 below.
    const repeatedReply = await findStandingReply({ conversationId, userMessageId: userMessage?.id });
    if (repeatedReply && (await globalConversationRepository.getConversationById(userId, conversationId))?.type === 'global') {
      return standingReplyResponse({ request, reply: repeatedReply, channelId: globalChannelId(userId), conversationId });
    }

    // REGENERATE (CHAT-3) re-answers a message already saved in this conversation. Read here,
    // before the credit gate a solo /help skips, so the turn knows what it is answering —
    // and read only through an OWNER-scoped lookup, because the conversation itself is not
    // resolved until after the gate: a foreign or unknown conversation answers the same 404
    // `resolveOrCreateConversation` would, before anything about its messages is consulted.
    // A pre-check only; the supersede write below re-resolves the message under the lock.
    let regenerated: UIMessage | undefined;
    if (intent.kind === 'regenerate') {
      const owned = conversationId
        ? await globalConversationRepository.getConversationById(userId, conversationId)
        : null;
      if (!owned || owned.type !== 'global') {
        return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
      }
      const target = await readRegenerateTarget(conversationId, intent.userMessageId, convertGlobalAssistantMessageToUIMessage);
      if (!target.ok) return target.response;
      regenerated = target.message;
    }
    // The user message this turn ANSWERS: the new one, or the one being regenerated.
    const answeredMessage = userMessage ?? regenerated;
    // A regenerate re-answers stored images on the model the Retry names — gate it as the send was.
    if (regenerated) {
      const visionRefusal = visionRefusalFor(regenerated, selectedModel);
      if (visionRefusal) return visionRefusal;
    }

    // Extracted once and reused below (isSoloHelpRequest here, and the
    // user-message-save block further down) — extractMessageContent must run
    // at most once per request.
    const userMessageContent = answeredMessage ? extractMessageContent(answeredMessage) : '';

    // A message that is nothing but the /help chip answers directly from code
    // (see help-responder.ts) — no model call, so no credit hold is taken for
    // it. Computed this early so it can gate the credit gate below. /help
    // combined with other text is a real question and stays on the LLM path.
    const isSoloHelpRequest = isSoloBuiltinCommand(userMessageContent, 'help');

    // Image security validation — validate file parts in the user message
    if (userMessage && hasFileParts(userMessage)) {
      const imageValidation = validateUserMessageFileParts(userMessage);
      if (!imageValidation.valid) {
        loggers.api.warn('Global Assistant Chat API: Image validation failed', { error: imageValidation.error });
        return NextResponse.json({ error: imageValidation.error }, { status: 400 });
      }

      // Vision capability gate — reject images sent to non-vision models
      if (selectedModel && !hasVisionCapability(selectedModel)) {
        loggers.api.warn('Global Assistant Chat API: Images sent to non-vision model', { model: selectedModel });
        return NextResponse.json(
          { error: `The selected model "${selectedModel}" does not support image attachments. Please choose a vision-capable model.` },
          { status: 400 }
        );
      }
    }

    // Parse read-only mode early (needed for message saving)
    const readOnlyMode = isReadOnly === true;
    // Parse web search mode (defaults to false - disabled)
    const webSearchMode = webSearchEnabled === true;

    // Prepaid credit gate: block out-of-credits users BEFORE persisting their message
    // OR creating the conversation row. Running it after the save would append the
    // prompt to the conversation and then 402, leaving an orphaned message that
    // reappears (duplicated) when the user tops up and retries — so this MUST precede
    // both writes below. Safe in billing-disabled deployments (returns unlimited) and
    // lazy-inits balances.
    //
    // The "or create the conversation row" half is why `resolveOrCreateConversation`
    // now runs BELOW this block rather than ~130 lines above it. It INSERTs on a first
    // message and emits `conversation:created`, so gating afterwards left an
    // out-of-credits first message with a durable empty conversation and a broadcast
    // announcing it — the same orphan class the paragraph above describes, one table
    // over. `page-chat-turn.ts` states this ordering rule and honours it; this surface
    // claimed to mirror it and mirrored only the message half.
    //
    // Consequence worth naming: a request that is BOTH out of credits and carrying an
    // unusable conversation id (foreign, or history-deleted) now answers 402/429 where
    // it used to answer 404. The gate is the cheaper and more actionable refusal.
    let userSubscriptionTier: string | undefined;
    let userImageGenerationModel: string | null = null;
    /** What the gate reserved against, for the mid-stream ceiling below. */
    let availableBalanceCents: number | null = null;
    let assistantKey: ModelKeyDecision = { source: 'managed' };
    let turnKey: Awaited<ReturnType<typeof decideTurnKey>> = { source: 'managed', runsModel: false };
    let gatePair: { provider: string; model: string } | null = null;
    {
      const [gateUser] = await db
        .select({
          subscriptionTier: users.subscriptionTier,
          currentAiProvider: users.currentAiProvider,
          currentAiModel: users.currentAiModel,
          imageGenerationModel: users.imageGenerationModel,
        })
        .from(users)
        .where(eq(users.id, userId));
      userSubscriptionTier = personalTurnTiers(gateUser?.subscriptionTier).capability;
      userImageGenerationModel = gateUser?.imageGenerationModel ?? null;
      // Metering-exempt providers (admin Z.ai Coder Plan) bill on a flat-rate external
      // subscription, so skip the credit gate entirely — no hold, no balance check —
      // and never debit at settle (see isMeteringExempt in trackAIUsage). Key the skip
      // on the RESOLVED provider (what actually runs): `glm` + an invalid model resolves
      // to the metered default, which must still be gated.
      const { provider: gateProvider, model: gateModel } = resolveProviderModel(
        selectedProvider, selectedModel, gateUser?.currentAiProvider, gateUser?.currentAiModel);
      // The pair the gate judged is the pair the turn runs: the factory must not re-read a saved selection that
      // changed in between (a key decided for OpenRouter must never be applied to another backend).
      gatePair = { provider: gateProvider, model: gateModel };
      // A solo /help never reaches streamText (see isSoloHelpRequest below), so
      // it costs nothing — skip the gate entirely rather than take a hold that
      // would need special-cased release on the short-circuit path.
      // The global assistant spends in the drive the person is in (SPEND-7) — only a drive
      // the SERVER resolved from contextRef, which is permission-checked. With no drive the
      // call spends personal credits (SPEND-8). The conversation's stored source (SPEND-3) is
      // read only if the caller owns it (the gate's shell filters on owner), since this runs
      // before the conversation is resolved.
      const locationSpend = conversationSpend(locationContext?.currentDrive?.id, conversationId);
      credit = { spend: locationSpend };
      // BYOK (ADR 0009): decided ONCE, on the same resolved provider and drive the gate uses, and the conversation
      // the turn replays (turn-key.ts). A turn on the person's own OpenRouter key takes no credit hold and is never charged.
      turnKey = await decideTurnKey({
        soloHelp: isSoloHelpRequest,
        callerKeySource: ctx.callerKeySource,
        resolve: () => resolveModelKeySource({ userId, provider: gateProvider, driveId: locationContext?.currentDrive?.id ?? null, conversationId }),
      });
      if ('refusal' in turnKey) return turnKey.refusal;
      assistantKey = { source: turnKey.source };
      assistantKeySource = assistantKey.source;
      if (!isMeteringExempt(gateProvider) && assistantKeySource !== 'user_key' && !isSoloHelpRequest) {
        const creditGate = await canConsumeAI(userId, personalTurnTiers(gateUser?.subscriptionTier).gate, {
          spend: locationSpend,
          estCostCents: estimateChatHoldCentsForModel(selectedModel),
          maxInFlight: MAX_CHAT_INFLIGHT,
        });
        if (!creditGate.allowed) {
          loggers.api.warn('Global Assistant Chat API: AI credit gate denied', {
            userId: maskIdentifier(userId),
            reason: creditGate.reason,
            conversationId,
          });
          return creditGateErrorResponse(creditGate.reason, creditGate.refusal);
        }
        holdId = creditGate.holdId;
        credit = turnCreditAfterGate(locationSpend, creditGate);
        availableBalanceCents = creditGate.balanceSnapshot?.netSpendableCents ?? null;
      }
    }

    // Mid-stream credit abort, matching the page surface. Without it a single
    // long agent loop could run past the balance the hold reserved: the gate
    // only checks ONCE, before the first token, and an agentic turn can spend
    // many multiples of its estimate across steps. `runAgentWithRetry` tests
    // `abortSignal.aborted` before deciding to retry, so an abort raised here
    // terminates the run rather than being read as a transient failure.
    const creditAbortController = holdId ? new AbortController() : null;
    turnTimer.mark('credit_gate');


    // Resolve existing conversation or auto-create on first message (lazy creation).
    // Clients generate the ID locally; this is the point where the DB row is guaranteed.
    // Deliberately AFTER the credit gate — see that block's comment for why the insert
    // must not happen for a request the gate is about to refuse.
    let conversation: typeof conversations.$inferSelect;
    let conversationIsNew = false;
    const caller = auth.tokenType === 'service' ? SERVICE_CALLER : callerOf(request);
    try {
      ({ conversation, isNew: conversationIsNew } = await resolveOrCreateConversation(userId, conversationId));
      if (conversationIsNew) countCreated('first-message', caller);
    } catch (e) {
      countNotCreated('first-message', caller);
      if (e instanceof ConversationOwnershipError || e instanceof ConversationHistoryDeletedError) {
        return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
      }
      throw e;
    }
    // BYOK (ADR 0009 I10): the conversation is the caller's and the gate admitted the turn: a managed turn marks it now,
    // before its message is saved.
    if (!('refusal' in turnKey)) await markManagedTurn(turnKey, conversation.id);

    // Process @mentions in the user's message
    let mentionSystemPrompt = '';
    // Universal Commands: resolved execution plans for every command token
    // present (zero or more). Each resolves independently and degrades,
    // never fails.
    let commandPlans: CommandExecutionPlan[] = [];
    let commandSystemPrompt = '';
    // Title resolved at save time (auto-generated from first user message when null).
    // Used in the broadcastGlobalConversationAdded call below so the sidebar
    // shows the real title rather than an empty string.
    let resolvedConversationTitle = conversation.title ?? '';

    // The model-facing prompt sections the ANSWERED message contributes (@mentions, command
    // injections) — for a new message and a regenerate alike (answered-message-prompts.ts).
    // The global assistant's drive context is wherever the user is browsing (the same
    // locationContext.currentDrive the suggest picker uses, so the picker and /help can't
    // drift); the resolver membership-verifies it. No drive → personal + built-ins only.
    const applyAnsweredPrompts = async (messageContent: string): Promise<void> => {
      ({ mentionSystemPrompt, commandPlans, commandSystemPrompt } = await planAnsweredMessagePrompts({
        messageContent,
        sender: driver,
        driveId: locationContext?.currentDrive?.id ?? null,
        isSoloHelpRequest,
        log: loggers.api,
        label: 'Global Assistant Chat API',
      }));
    };

    // Save user's message immediately to database
    // Set below (fire-early/await-late — see the ask_user branches ~90 lines
    // down) and joined right before the history load, so its DB round trip
    // overlaps with the independent setup in between instead of blocking it.
    let askUserSyncPromise: Promise<unknown> | undefined;
    if (userMessage) {
      try {
        const messageId = resolveMessageId(userMessage.id);
        // Reassign so every downstream use of `userMessage` (the broadcast below,
        // any future read) agrees with what was actually persisted — see the
        // equivalent comment in apps/web/src/app/api/ai/chat/route.ts.
        userMessage.id = messageId;
        const messageContent = userMessageContent;

        await applyAnsweredPrompts(messageContent);

        loggers.api.debug('Global Assistant Chat API: Saving user message immediately', { id: messageId, contentLength: messageContent.length });
        
        // Atomic re-check immediately adjacent to the write: `resolveOrCreateConversation`
        // resolved this conversation as active above, but the @mention processing and
        // command resolution in between do their own unrelated I/O — plenty of room for
        // a concurrent History-delete to commit in
        // that gap. A `SELECT ... FOR UPDATE` + the insert in ONE short transaction (not
        // wrapping any of the intervening work, which must never run inside an open
        // transaction) closes that window rather than trusting the stale earlier read
        // (review finding — chatgpt-codex-connector and coderabbitai on PR #2299).
        await messageRepository.saveGlobalMessage({
          messageId,
          conversationId,
          userId,
          role: 'user',
          content: messageContent,
          toolCalls: undefined,
          toolResults: undefined,
          uiMessage: userMessage, // Pass UIMessage to preserve part ordering
          ...userMessageSource(ctx),
          triggeredBy: { userId, browserSessionId },
          // Same atomic isActive re-check as before the repository
          // extraction, now inside the repository's own transaction.
          beforeSave: async (tx) => {
            const [row] = await tx
              .select({ isActive: conversations.isActive })
              .from(conversations)
              .where(eq(conversations.id, conversationId))
              .for('update')
              .limit(1);
            if (!row?.isActive) throw new ConversationHistoryDeletedError();
          },
        });

        auditRequest(request, { eventType: 'data.write', userId, resourceType: 'global_chat_message', resourceId: conversationId, details: {
          action: 'chat_message',
        } });

        // lastMessageAt now bumps inside the repository's save transaction
        // (with the rev counter); only the auto-title remains route-side.
        if (!conversation.title) {
          // Auto-generate title from first user message. Guarded in-SQL
          // (title IS NULL) + rev-bumped + emitted by the repository.
          const title = deriveConversationTitle(messageContent);
          resolvedConversationTitle = title;
          await globalConversationRepository.autoTitleConversation(conversationId, title);
        }

        loggers.api.debug('Global Assistant Chat API: User message saved to database', {});
      } catch (error) {
        const refusal = userMessageSaveRefusal(error);
        if (refusal) return refusal;
        loggers.api.error('Global Assistant Chat API: Failed to save user message', error as Error);
        return NextResponse.json({
          error: 'Failed to save message to database',
          details: error instanceof Error ? error.message : 'Unknown database error',
          userMessage: userMessage // Preserve user input for retry
        }, { status: 500 });
      }

      // A typed message was sent instead of answering a pending ask_user
      // question — dismiss it so the model doesn't re-ask. Kicked off here
      // (not awaited) and joined via askUserSyncPromise just before the
      // history load below, so its DB round trip overlaps with the
      // independent setup in between instead of blocking it.
      askUserSyncPromise = dismissPendingAskUserForGlobalConversation({ conversationId }).catch((error) => {
        loggers.api.error('Global Assistant Chat API: Failed to dismiss pending ask_user question', error as Error);
      });
    } else if (intent.kind === 'tool_answer') {
      // Resume request: the client answered a pending ask_user question via
      // addToolResult (no new user message). Merge the answer into the
      // persisted assistant row so history load below picks it up. Same
      // fire-early/await-late pattern as the dismissal branch above.
      if (intent.results.length > 0) {
        askUserSyncPromise = applyAskUserResultsToGlobalMessage({
          messageId: intent.assistantMessageId,
          conversationId,
          results: intent.results,
        }).catch((error) => {
          loggers.api.error('Global Assistant Chat API: Failed to merge ask_user answer', { conversationId, surface: 'global', errorType: error instanceof Error ? error.name : 'unknown' });
        });
      }
    } else if (intent.kind === 'regenerate') {
      // REGENERATE (CHAT-3) — see the page twin: not re-saved, its prompt sections rebuilt, its
      // old replies superseded only once nothing can refuse the turn.
      await applyAnsweredPrompts(userMessageContent);
    }

    // REGENERATE's write — see the page twin and `supersedeForRegenerate`.
    const supersedeRegenerated = async (userMessageId: string) =>
      supersedeForRegenerate({
        conversationId,
        channelId: globalChannelId(userId),
        userMessageId,
        scope: { kind: 'global', ownerId: userId },
        legacyChannelId: globalChannelId(userId),
        triggeredBy: { userId, displayName: await turnActorDisplayName(userId), browserSessionId },
      });

    // The user's /help message is already durably saved above (same generic
    // update as any other message) — answer it directly from code and return
    // before any of the provider/history/lifecycle machinery below runs. No
    // streamText, no credit hold (skipped above). It still takes the SAME
    // per-conversation takeover and realtime broadcasts every other send
    // gets (review finding — chatgpt-codex-connector, PR #2329): without
    // them, a solo /help from a second tab wouldn't take over an in-flight
    // generation on this conversation, and other open tabs would see
    // neither side of the turn until a refetch.
    if (isSoloHelpRequest) {
      if (intent.kind === 'regenerate') {
        const refusal = await supersedeRegenerated(intent.userMessageId);
        if (refusal) return refusal;
      }
      const helpChannelId = globalChannelId(userId);
      const helpDisplayName = await turnActorDisplayName(userId);

      if (conversationIsNew) {
        broadcastGlobalConversationAdded(helpChannelId, {
          conversation: {
            id: conversation.id,
            title: resolvedConversationTitle,
            type: conversation.type,
            createdAt: conversation.createdAt.toISOString(),
          },
          triggeredBy: { userId, displayName: helpDisplayName, browserSessionId },
        }).catch(() => {});
      }
      // A regenerated /help was broadcast when it was first sent.
      if (userMessage) {
        broadcastChatUserMessage({
          message: userMessage,
          pageId: helpChannelId,
          conversationId,
          triggeredBy: { userId, displayName: helpDisplayName, browserSessionId },
        }).catch(() => {});
      }

      await startGenerationExclusive({
        conversationId,
        run: () => takeOverConversationStreams({ conversationId, channelId: helpChannelId }),
      });

      return await respondWithHelpAnswer({
        sender: driver, // the /help list is the driver's own, asked through their credential
        driveId: locationContext?.currentDrive?.id ?? null,
        // The one message this reply answers — see the page twin.
        originalMessages: answeredMessage ? [answeredMessage] : [],
        persist: (payload, messageId) =>
          saveTerminalGlobalAssistantMessage({
            messageId,
            conversationId,
            userId,
            role: 'assistant',
            status: 'complete',
            ...payload,
          }),
      });
    }

    // Create AI provider using factory service
    // An explicit selection is passed as asked (POL-8 judges it as asked); one left to the saved settings is pinned
    // to the pair the gate resolved from them.
    const providerRequest: ProviderRequest = {
      selectedProvider: selectedProvider || gatePair?.provider,
      selectedModel: selectedModel || gatePair?.model,
    };

    // POL-8: the org of the drive the turn runs in (the same server-resolved drive the spend uses).
    // BYOK: the SAME decision the gate acted on, so the provider runs on the key the gate assumed.
    const providerResult = await createAIProvider(userId, providerRequest, { driveId: locationContext?.currentDrive?.id ?? null, keySource: assistantKey, modelCall: { sessionId: authSessionIdOf(auth) ?? null, conversationId } });

    if (isProviderError(providerResult)) {
      return createProviderErrorResponse(providerResult);
    }
    turnTimer.mark('provider_ready');

    // POL-8: a command's pages reach this turn's model only when their org allows the model it resolved.
    ({ plans: commandPlans, prompt: commandSystemPrompt } = await commandsForModel(commandPlans, toolModelContext(providerResult)));

    const { model, provider: currentProvider, modelName: currentModel } = providerResult;

    // Built here rather than beside the controller above: the per-step cost math
    // needs the RESOLVED model name, which only exists once the provider has
    // been chosen.
    const onStepFinishForCredits =
      creditAbortController && availableBalanceCents !== null
        ? makeOnStepFinishHandler(creditAbortController, availableBalanceCents, currentModel ?? 'unknown')
        : null;

    // Free users are limited to the free-model allowlist; defends against a model id
    // submitted directly in the request bypassing the settings-time gate.
    // Through the shared entitlement decision, not a hand-rolled pair of
    // checks. `generation-admission.ts` exists to be the ONE answer to "may
    // this caller run this provider/model"; the page surface used it while this
    // one re-derived it, which is how two surfaces of the same product come to
    // disagree about who may use which model.
    const admission = resolveGenerationAdmission({
      provider: currentProvider,
      model: currentModel,
      // WAL-8: the tier of whoever funds this call, as the gate resolved it.
      subscriptionTier: credit.entitlementTier ?? userSubscriptionTier,
      isAdmin: auth.role === 'admin',
      requiresProSubscription,
      ownKey: assistantKeySource === 'user_key',
    });
    if (!admission.allowed) {
      if (admission.reason === 'provider_admin_only') return createAdminRestrictedResponse();
      loggers.api.warn('Global Assistant Chat API: paid plan required for model', {
        userId: maskIdentifier(userId),
        provider: currentProvider,
        model: currentModel,
        subscriptionTier: userSubscriptionTier,
      });
      return createSubscriptionRequiredResponse();
    }

    // Update user's current provider/model if changed
    await updateUserProviderSettings(userId, selectedProvider, selectedModel);

    loggers.api.debug('Global Assistant Chat API: Read-only mode', { isReadOnly: readOnlyMode });

    // DATABASE-FIRST ARCHITECTURE:
    // PageSpace uses database as the single source of truth for all messages.
    // We MUST read conversation history from database, not from client's request.
    // This ensures edited messages, multi-user changes, and any database updates
    // are reflected in the AI's context immediately.
    loggers.api.debug('Global Assistant Chat API: Loading conversation history from database', {
      conversationId
    });

    // Join the ask_user resume/dismiss write (if any) before loading history,
    // so this turn's model context reflects it — fired early above to
    // overlap with the independent setup between there and here.
    if (askUserSyncPromise) await askUserSyncPromise;

    // Read ALL active messages from database (source of truth). Exclude 'streaming'
    // placeholders — this load is the model-context source AND the compaction source, so a
    // placeholder here would both poison this job's own turn and risk being silently
    // summarized into a durable compaction. 'interrupted' rows stay included — they are
    // terminal, real partial output. See Server Stream Durability epic PR 2.
    // Through the repository since the message-table merge (epic
    // "Agent-Session Single Source of Truth", Phase 4 / D6): `messages` was
    // always the global leg, so no rows move — what changes is that the one
    // reader for durable messages is now the same seam the page chat uses, and
    // the query stops being spelled out a second time here.
    if (intent.kind === 'regenerate') {
      const refusal = await supersedeRegenerated(intent.userMessageId);
      if (refusal) return refusal;
    }
    const summaryState = await readSummaryBeforeHistory(conversationId, { source: 'global' }, { id: userId });
    const dbMessages = await messageRepository.getMessagesByConversationId(conversationId);
    turnTimer.mark('history_loaded');

    // Convert database messages to UI format
    const conversationHistory = await Promise.all(dbMessages.map(msg =>
      convertGlobalAssistantMessageToUIMessage({
        id: msg.id,
        conversationId: msg.conversationId,
        userId: msg.userId,
        role: msg.role,
        content: msg.content,
        toolCalls: msg.toolCalls,
        toolResults: msg.toolResults,
        createdAt: msg.createdAt,
        isActive: msg.isActive,
        editedAt: msg.editedAt,
        status: msg.status,
      })
    ));
    turnTimer.mark('history_converted');

    loggers.api.debug('Global Assistant Chat API: Loaded conversation history from database', {
      messageCount: conversationHistory.length,
      conversationId
    });


    // modelMessages and stableBoundaryIndex are computed AFTER finalSystemPrompt
    // and finalTools are assembled (later in this handler), so that the compaction
    // token budget can count all three major cost components accurately.
    // The visual-content injection helper is also defined here for reuse below.
    const MAX_MESSAGES_WITH_IMAGES = 10;
    const injectVisualContent = (msgs: UIMessage[]): UIMessage[] =>
      msgs.map((msg: UIMessage) => {
        if (msg.role === 'assistant' && msg.parts) {
          const toolResults = msg.parts.filter((part) => {
            if (part && typeof part === 'object' && 'type' in part && part.type === 'tool-result') {
              const result = (part as { result?: unknown }).result;
              if (result && typeof result === 'object' && 'type' in result && 'imageDataUrl' in result) {
                return (result as { type: string }).type === 'visual_content';
              }
            }
            return false;
          });
          if (toolResults.length > 0) {
            const newParts = [...msg.parts];
            toolResults.forEach((toolResult) => {
              const result = (toolResult as { result?: { imageDataUrl?: string; title?: string } }).result;
              if (result?.imageDataUrl) {
                newParts.push({
                  type: 'data-visual-content' as const,
                  data: { imageDataUrl: result.imageDataUrl, title: result.title || 'Visual content' },
                });
                const mutableResult = result as { imageDataUrl?: string; title?: string };
                delete mutableResult.imageDataUrl;
              }
            });
            return { ...msg, parts: newParts };
          }
        }
        return msg;
      });

    // Sandbox-tier eligibility for this conversation (the payer's plan and the
    // drive's own tier) — computed BEFORE any tool filtering reads it. The
    // tier question is per-conversation, not per-person: a free-tier user in a
    // paid drive's session gets the drive's tools, and a paid user in a drive
    // they could never fund AND hid tools a paid visitor's driveless session
    // funds fine. A conversation already bound to a session uses that
    // session's own coordinates, exactly as provisioning will. Without this,
    // a free-tier assistant advertised bash/git tools that always answer
    // tier_ineligible — and those git tool NAMES in `currentTools` then
    // suppressed the user's working GitHub OAuth integration tools.
    const sandboxTierEligible = await resolveSandboxToolEligibilityForConversation(
      conversation.id,
      'global',
      driver,
    );
    turnTimer.mark('sandbox_eligibility');

    // Location, drive prompt, personalization and timezone, agent awareness and
    // the drive tree: the ONE assembly Imago's turn runs too
    // (`assistant-surface.ts`). Session-only surface (AUTH_OPTIONS_WRITE allows
    // 'session' only), so the scope ceiling is always empty here; passed
    // explicitly anyway so this stays correct if the auth methods ever widen.
    const assistantContext = await buildAssistantContext({
      actor: driver,
      location: requestedLocation,
      excludedDriveIds,
      readOnly: readOnlyMode,
      showPageTree: showPageTree === true,
      allowedDriveIds: getAllowedDriveIds(auth),
      run: toolModelContext(providerResult),
      timer: turnTimer,
    });
    const { personalization, locationPrompt, drivePromptSection, agentAwarenessPrompt, pageTreePrompt } = assistantContext;
    const timestampSystemPrompt = assistantContext.timestampPrompt;
    const userTimezone = assistantContext.timezone;

    // The Global Assistant's own guidance — the exploration rules and the
    // conversation-type report — lives beside the page surface's assembly in
    // `buildAgentSystemPrompt`, so the two can be read against each other.

    // The Global Assistant's tools — the selection Imago's turn shares
    // (`selectAssistantTools`): core tools up front, the rest behind
    // tool_search/execute_tool, the payer-tier compute gate applied before
    // anything (integration suppression included) reads the set.
    const presentationHost = auth.tokenType === 'session'
      ? await resolvePresentationHost(requestBody.presentation, conversationId, driver)
      : null;
    const toolSelection = await selectAssistantTools({
      presentationHost,
      actor: driver,
      readOnly: readOnlyMode,
      webSearch: webSearchMode,
      imageGen: imageGenEnabled === true,
      isAdmin: auth.role === 'admin',
      sandboxTierEligible,
      // Session-only surface (AUTH_OPTIONS_WRITE allows 'session' only), so
      // this is always false today; passed explicitly like allowedDriveIds
      // above so the surface stays correct if the auth methods ever widen.
      driveScoped: isDriveScopedPrincipal(auth),
      commandDriveId: locationContext?.currentDrive?.id ?? null,
      modelKeySource: assistantKeySource,
      timer: turnTimer,
    });
    const filteredAllTools = toolSelection.allTools;
    const userCommandCatalog = toolSelection.userCommandCatalog;
    const availableToolNames = Object.keys(filteredAllTools);
    const turnSkills = startTurnSkills({
      userId,
      ownModelKey: assistantKeySource === 'user_key',
      contentDriveIds: [locationContext?.currentDrive?.id],
      surface: 'global',
      conversationId,
      history: conversationHistory,
      allowedToolNames: availableToolNames,
      catalog: userCommandCatalog,
      commandPlans,
    });
    const skillCatalogPrompt = buildBuiltinSkillCatalog(availableToolNames);

    // Active plan pointer. Same volatility class as the skill catalog: it
    // changes only when the agent calls set_plan/clear_plan, never on
    // navigation, so it is cache-stable per conversation. It has to be here
    // rather than in the volatile block — the compaction summary is lossy, and
    // this pointer is precisely what the agent needs after a summary.
    const planActor = { userId, accessActor: driver, conversationId: conversation.id, chatSource: { type: 'global' as const }, ...toolModelContext(providerResult) };
    const activePlan = await getActivePlan(conversation.id, driver, async (pageId) =>
      canViewAssistantPlanPage(planActor, pageId, (id) => canUserViewPage(driver, id)),
    );
    turnTimer.mark('active_plan_loaded');
    const activePlanPrompt = buildActivePlanPrompt(activePlan);

    const nonCoreToolNamesPrompt = buildNonCoreToolNamesPrompt(toolSelection.nonCoreToolNames);
    const finalSystemPrompt = buildAgentSystemPrompt({
      surface: 'global',
      readOnly: readOnlyMode,
      personalization,
      allowedToolNames: availableToolNames,
      skillCatalog: skillCatalogPrompt,
      activePlan: activePlanPrompt,
      pageTree: pageTreePrompt,
      conversationType: conversation.type,
      conversationContextId: conversation.contextId,
      includeAskUser: true,
      drivePromptSection,
      agentAwareness: agentAwarenessPrompt,
      nonCoreToolNames: nonCoreToolNamesPrompt,
    });

    turnTimer.mark('system_prompt');

    let finalTools: ToolSet = toolSelection.tools;

    loggers.api.debug('Global Assistant Chat API: Tool modes', {
      isReadOnly: readOnlyMode,
      webSearchEnabled: webSearchMode,
      totalTools: Object.keys(finalTools).length
    });

    // INTEGRATION TOOLS: the shared assistant resolver (Imago runs it too);
    // the drive-in-view scope is asked through the driver (org sign-in policy included).
    try {
      const integrationResolver = await import('@/lib/ai/core/integration-tool-resolver');
      turnTimer.mark('integrations_import');
      const integrationTools = await integrationResolver.resolveAssistantIntegrationTools({
        actor: driver,
        agentId: null,
        driveInView: locationContext?.currentDrive?.id || null,
        // filteredAllTools (not finalTools) carries raw tool names as top-level
        // keys — finalTools is always { ...coreTools, tool_search, execute_tool },
        // which never contains sandbox git/gh tool names directly.
        currentTools: filteredAllTools,
      });
      turnTimer.mark('integrations_ready');
      if (Object.keys(integrationTools).length > 0) {
        finalTools = mergeToolSets(finalTools, integrationTools);
        loggers.api.info('Global Assistant: Merged integration tools', {
          integrationToolCount: Object.keys(integrationTools).length,
          totalTools: Object.keys(finalTools).length,
        });
      }
    } catch (error) {
      loggers.api.error('Global Assistant: Failed to resolve integration tools', error as Error);
    }

    // Merge MCP tools if provided
    if (mcpTools && mcpTools.length > 0) {
      try {
        loggers.api.info('Global Assistant Chat API: Integrating MCP tools from desktop', {
          mcpToolCount: mcpTools.length,
          toolNames: mcpTools.map((t: MCPTool) => `mcp:${t.serverName}:${t.name}`),
          userId: maskIdentifier(userId),
          conversationId
        });

        // Convert MCP tools to AI SDK format
        const mcpToolSchemas = convertMCPToolsToAISDKSchemas(mcpTools);

        // Create execute functions that proxy to WebSocket bridge.
        // Sort keys so tool array order is deterministic across requests (only real config
        // changes — webSearch/readOnly/MCP/exposure-mode — may change the tool array).
        const mcpToolsWithExecute: Record<string, unknown> = {};
        for (const toolName of Object.keys(mcpToolSchemas).sort()) {
          const toolSchema = mcpToolSchemas[toolName];
          mcpToolsWithExecute[toolName] = {
            ...toolSchema,
            execute: async (args: Record<string, unknown>) => {
              // Parse tool name using shared parser (supports both mcp:server:tool and legacy mcp__server__tool)
              const parsed = parseMCPToolName(toolName);
              if (!parsed) {
                throw new Error(`Invalid MCP tool name format: ${toolName}`);
              }
              const { serverName, toolName: originalToolName } = parsed;

              loggers.api.debug('MCP Tool Execute: Calling tool via bridge', {
                toolName,
                serverName,
                originalToolName,
                userId: maskIdentifier(userId)
              });

              // executeTool returns Promise<unknown> - resolves with result or rejects with error
              const result = await getMCPBridge().executeTool(userId, serverName, originalToolName, args);
              return result;
            }
          };
        }

        // Merge MCP tools with PageSpace tools, then sanitize for provider compatibility
        // (many providers reject colons in tool names - sanitization converts mcp:server:tool to mcp__server__tool)
        finalTools = sanitizeToolNamesForProvider({ ...finalTools, ...mcpToolsWithExecute } as Record<string, ToolSet[string]>) as ToolSet;

        loggers.api.info('Global Assistant Chat API: Successfully merged MCP tools', {
          totalTools: Object.keys(finalTools).length,
          mcpTools: Object.keys(mcpToolSchemas).length,
          pageSpaceTools: Object.keys(finalTools).length - Object.keys(mcpToolSchemas).length
        });
      } catch (error) {
        loggers.api.error('Global Assistant Chat API: Failed to integrate MCP tools', error as Error, {
          userId: maskIdentifier(userId),
          conversationId
        });
        // Continue without MCP tools rather than failing the entire request
      }
    } else {
      loggers.api.debug('Global Assistant Chat API: No MCP tools provided in request', {
        userId: maskIdentifier(userId),
        conversationId
      });
    }

    // Always inject the finish tool so the model can signal task completion
    finalTools = { ...finalTools, ...finishTool } as ToolSet;

    // notify_user is available to every agent (SLP-2.2) and always notifies the
    // person this turn runs for, so — like finish — no allowlist or exposure mode
    // keeps it from the model.
    finalTools = { ...finalTools, ...notifyUserTools } as ToolSet;

    // Interactive ask_user tool (execute-less, pauses the turn for user input).
    // Injected here like finish — deliberately NOT in filteredAllTools/nonCoreTools,
    // so it never enters the tool_search catalog or the execute_tool dispatch map
    // (execute_tool would crash on an execute-less tool).
    finalTools = { ...finalTools, ...askUserTools } as ToolSet;
    // The Tier B approval click (GA wave 2), injected by the shared helper ONLY
    // when the bound session is on a LOCAL environment.
    const envApproval = await withEnvApprovalTool(finalTools, conversation.id, { actor: driver, toolCatalog: filteredAllTools });
    finalTools = envApproval.tools as ToolSet;
    const { pauseToolNames } = envApproval;

    // Guard against stale tool-result media (read_page images/PDFs, browser
    // screenshots, sandbox images from an earlier turn) being re-embedded when history is
    // re-converted for a model or provider that cannot take them. After the approval tool above, whose result can be an image.
    finalTools = guardToolResultMedia(finalTools, getToolMediaCapabilities(currentModel, currentProvider));

    // Sanitize, compact, and elide via the unified seam.
    // finalSystemPrompt + finalTools are now known — pass for accurate token budgeting.
    // IIFE keeps the outputs const (each is assigned exactly once).
    const { modelMessages, stableBoundaryIndex, scheduleCompaction, scheduleOverflowCompaction, contextMessagesForTracking } =
      await (async () => {
        const prepared = await prepareHistoryForModel({
          history: conversationHistory,
          conversationId,
          source: 'global',
          summaryState,
          model: currentModel,
          provider: currentProvider,
          systemPrompt: finalSystemPrompt,
          tools: finalTools as Record<string, unknown>,
          user: { id: userId, role: auth.role ?? null },
          spend: credit.spend,
          // BYOK: the compaction this turn schedules decides as the turn did (ADR 0009).
          keySource: assistantKeySource,
        });
        turnTimer.mark('history_compacted');

        // Limit visual-content injection to the last MAX_MESSAGES_WITH_IMAGES items;
        // the earlier head is kept intact so the full prepared context reaches the model.
        const visualCutoff = Math.max(0, prepared.messages.length - MAX_MESSAGES_WITH_IMAGES);
        const headMessages = prepared.messages.slice(0, visualCutoff);
        const recentTail = prepared.messages.slice(visualCutoff);
        const processedTail = [
          ...headMessages,
          ...injectVisualContent(recentTail),
        ] as Parameters<typeof convertToModelMessages>[0];

        // Post-compaction view for context tracking: summary (as a synthetic
        // UIMessage) + the exact processed tail that was sent to the model.
        // Using processedTail (not prepared.messages) ensures imageDataUrl stripping
        // and data-visual-content injection are reflected in the tracked byte count.
        const contextMessagesForTracking = prepared.summaryText
          ? [
              { role: 'user' as const, parts: [{ type: 'text' as const, text: prepared.summaryText }] },
              ...(processedTail as UIMessage[]),
            ]
          : (processedTail as UIMessage[]);

        const { modelMessages, stableBoundaryIndex } = await finishModelRequest({
          prepared,
          tail: processedTail,
          tools: finalTools,
        });
        turnTimer.mark('model_messages_built');

        return {
          modelMessages,
          stableBoundaryIndex,
          scheduleCompaction: prepared.scheduleCompaction,
          scheduleOverflowCompaction: prepared.scheduleOverflowCompaction,
          contextMessagesForTracking,
        };
      })();

    loggers.api.debug('Global Assistant Chat API: Starting streamText', { model: currentModel, isReadOnly: readOnlyMode });

    // Calculate context size BEFORE streaming (for real context window tracking).
    // Uses the post-compaction message set so the admin context viewer and
    // monitoring agree with what was actually sent to the model.
    const contextCalculation = calculateTotalContextSize({
      systemPrompt: finalSystemPrompt,
      messages: contextMessagesForTracking,
      tools: finalTools,
      model: currentModel,
      provider: currentProvider,
    });

    loggers.api.debug('Global Assistant Chat API: Context calculation', {
      contextSize: contextCalculation.totalTokens,
      messageCount: contextCalculation.messageCount,
      systemPromptTokens: contextCalculation.systemPromptTokens,
      toolTokens: contextCalculation.toolDefinitionTokens,
      wasTruncated: contextCalculation.wasTruncated,
    });

    turnTimer.mark('history_prepared');
    turnTimer.annotate({
      contextTokens: contextCalculation.totalTokens,
      systemPromptTokens: contextCalculation.systemPromptTokens,
      toolDefinitionTokens: contextCalculation.toolDefinitionTokens,
    });

    const serverAssistantMessageId = createId();
    cleanupContext = { conversationId, serverAssistantMessageId, userId };

    const { streamId, signal: abortSignal, controller: abortController } = createStreamAbortController({ userId, messageId: serverAssistantMessageId });
    /** The user's Stop, composed with the mid-stream credit ceiling. */
    const generationAbortSignal = creditAbortController
      ? AbortSignal.any([abortSignal, creditAbortController.signal])
      : abortSignal;
    activeStreamId = streamId;

    const channelId = globalChannelId(userId);
    const displayName = await turnActorDisplayName(userId);
    turnTimer.mark('display_name_ready');

    if (conversationIsNew) {
      broadcastGlobalConversationAdded(channelId, {
        conversation: {
          id: conversation.id,
          title: resolvedConversationTitle,
          type: conversation.type,
          createdAt: conversation.createdAt.toISOString(),
        },
        triggeredBy: { userId, displayName, browserSessionId },
      }).catch(() => {});
    }

    if (userMessage) {
      broadcastChatUserMessage({
        message: userMessage,
        pageId: channelId,
        conversationId,
        triggeredBy: { userId, displayName, browserSessionId },
      }).catch(() => {});
    }

    // Per-conversation in-flight guard, stream lifecycle and the 'streaming'
    // placeholder — SHARED with the page-agent strategy
    // (`start-chat-generation.ts`). Without the guard the global assistant
    // happily starts a second generation on the same conversation — two agents,
    // two assistant rows, two bills. The takeover/lock/placeholder reasoning now
    // lives in that one module rather than in two copies.
    const generation = await startChatGeneration({
      userMessageId: userMessage?.id,
      answeredMessageId: answeredMessage?.id,
      conversationId,
      channelId,
      messageId: serverAssistantMessageId,
      userId,
      displayName,
      browserSessionId,
      streamId,
      isShared: conversation.isShared === true,
      scope: { kind: 'global', userId },
    });
    if ('standingReply' in generation) {
      // Another request with this message got here first.
      removeStream({ streamId });
      return standingReplyResponse({ request, reply: generation.standingReply, channelId, conversationId });
    }
    ({ lifecycle } = generation);
    turnTimer.mark('generation_started');
    turnTimer.annotate({ conversationId, messageId: serverAssistantMessageId, provider: currentProvider, model: currentModel });

    // Bind the terminal write to the abort itself. onAbort (below) already calls finish(true),
    // but it only fires while a streamText is live — and a cross-instance abort now WAITS for
    // this row to settle before deciding what to tell the user. See attachStreamFinisher.
    attachStreamFinisher({ streamId, finish: lifecycle.finish });

    // Pre-aborted: a pending-abort intent was consumed in createStreamLifecycle (#2028 item 1).
    // The user pressed Stop during the preflight window. Abort the controller so streamText
    // never starts; the lifecycle handle is already finished and its finish() is a no-op.
    if (lifecycle.preAborted) {
      abortController.abort();
      removeStream({ streamId });
    }

    // Outcome of the retry shell, shared from execute() to onFinish(). Carries the
    // summed usage/steps for billing plus the success flag, abort detection, and retry
    // observability — so no separate usage/steps promises are needed.
    let agentRun: RunAgentWithRetryResult | undefined;

    const sdkStream = createUIMessageStream<UIMessage>({
      // EMPTY, deliberately (CHAT-8) — see the page twin: a trailing assistant row in the
      // history made the SDK continue it and copy its parts into the new reply.
      originalMessages: [],
      generateId: () => serverAssistantMessageId,
      execute: async ({ writer }) => {
        // Pre-aborted (#2028 item 1, see StreamLifecycleHandle.preAborted) — nothing past this
        // point can ever reach the model. Skip straight to onFinish rather than relying on the
        // already-aborted signal to short-circuit streamText's underlying fetch.
        if (lifecycle!.preAborted) return;

        // SPEND-4 fallback part, then the command execution indicators (UX spec §7):
        // the preamble both turns write before the model runs (turn-preamble.ts).
        writeTurnPreamble(writer, { messageId: serverAssistantMessageId!, credit, commandPlans });
        // Resolve once outside the per-attempt factory (the factory is synchronous).
        const modelCapabilitiesForTools = await getModelCapabilities(currentModel, currentProvider);
        // Server-side, in-request retry: transparently re-drive the loop under one
        // message envelope when an attempt drops mid-loop or ends without finishing.
        // The loop lives inside execute(), so onFinish still fires exactly once below.
        // Built once per turn, not per streamText call: a recovered run (CHAT-7) is a second
        // call, and tools that move the agent's focus (create_page) mutate currentWorkingPage
        // in place — a fresh object per call would reset it to the turn-start page.
        const toolExecutionContext = {
          userId,
          presentationHost,
          accessActor: driver, // tools ask org sign-in policy of the global turn's driver
          timezone: userTimezone,
          // POL-8: the tools are judged by the model this turn resolved.
          ...toolModelContext(providerResult),
          conversationId,
          // notify_user opens the notification at this turn's reply (SLP-2.2).
          assistantMessageId: serverAssistantMessageId,
          locationContext,
          // Turn-start snapshot of the agent's working page — tools that
          // shift focus (e.g. create_page) mutate this in place so later
          // tool calls in the same turn track the agent's own actions
          // rather than staying pinned to the turn-start snapshot.
          currentWorkingPage: locationContext?.currentPage ? {
            id: locationContext.currentPage.id,
            title: locationContext.currentPage.title,
            type: locationContext.currentPage.type,
          } : undefined,
          modelCapabilities: modelCapabilitiesForTools,
          isAdmin: auth.role === 'admin',
          subscriptionTier: userSubscriptionTier,
          imageGenerationModel: userImageGenerationModel ?? DEFAULT_IMAGE_MODEL,
          creditSpend: credit,
          chatSource: { type: 'global' as const },
          authSessionId: authSessionIdOf(auth),
          // Worker-dispatch chain depth (spawn_session/send_session) — the
          // X-Agent-Dispatch-Depth header is how depth survives the HTTP
          // hop; forging it low is the default, forging it high only
          // restricts the forger. 0 for a direct user request.
          agentCallDepth: agentDispatchDepth,
        };
        const toSentMessages = await turnSkills.contextAppender(toolExecutionContext, {
          timestampPrompt: timestampSystemPrompt,
          locationPrompt,
          environmentPrompt: envApproval.environmentPrompt,
          mentionPrompt: mentionSystemPrompt,
          commandPrompt: commandSystemPrompt,
        });
        const runResult = await runAgentWithRetry({
          writer,
          // The COMPOSED signal: this loop checks `abortSignal.aborted` before
          // deciding to retry, so a credit abort has to be visible here or the
          // shell would re-drive a run the ceiling just stopped.
          abortSignal: generationAbortSignal,
          baseMessages: modelMessages,
          finishToolName: FINISH_TOOL_NAME,
          pauseToolNames,
          maxSteps: AGENT_MAX_STEPS,
          startTimeMs: startTime,
          logger: loggers.api,
          toSentMessages,
          // A transcript that outgrows the model's window is cut and retried once, and
          // compacted at once (CHAT-7). Same model and provider the history seam budgeted on.
          contextOverflow: {
            contextWindowTokens: getContextWindowSize(currentModel, currentProvider),
            overheadTokens: contextCalculation.systemPromptTokens + contextCalculation.toolDefinitionTokens,
            onOverflow: scheduleOverflowCompaction,
          },
          buildStreamText: (messages, opts) => {
            turnTimer.modelRequest();
            // Apply cache breakpoints: A) last message, B) summary/elision boundary.
            const cachedMessages = withCacheBreakpoints(toSentMessages(messages), cacheBoundaryFor(stableBoundaryIndex, opts));
            return streamText({
            model,
            // Stable system prompt — volatile sections removed; stays byte-identical
            // across turns so provider prefix caches are not invalidated. It carries
            // its own breakpoint so a turn's first request reads tools+system from
            // cache; the last-message breakpoint sits on bytes that never recur.
            system: withSystemCacheBreakpoint(finalSystemPrompt),
            messages: cachedMessages,
            tools: finalTools,
            // hasToolCall on the pause tools is documentation: ask_user has no
            // execute, so v6 halts the loop on it anyway (finishReason 'tool-calls').
            stopWhen: [finishWithReply(FINISH_TOOL_NAME), ...pauseToolNames.map((name) => hasToolCall(name)), stepCountIs(opts?.maxSteps ?? AGENT_MAX_STEPS)],
            // The user's Stop composed with the mid-stream credit ceiling —
            // the registry signal alone only fires on an explicit user stop.
            abortSignal: opts?.abortSignal ?? generationAbortSignal,
            onStepFinish: onStepFinishForCredits
              ? async ({ usage }) => { onStepFinishForCredits(usage); }
              : undefined,
            experimental_context: toolExecutionContext,
            // Unparseable execute_tool arguments become
            // readable execute_tool results instead of redacted tool errors (see execute-tool-envelope.ts).
            experimental_repairToolCall: repairDeferredToolCall,
            maxRetries: opts?.maxRetries ?? 20,
            onError: createStreamErrorHandler(loggers.api, 'Global Assistant Chat API: Stream step error', {
              userId: maskIdentifier(userId),
              conversationId,
              streamId,
              model: currentModel,
              provider: currentProvider,
            }),
            onAbort: () => {
              // The shell gave up on a stalled closing call: the turn goes on to its marker.
              if (!generationAbortSignal.aborted) return;
              loggers.api.info('Global Assistant Chat API: Stream aborted by user', {
                userId: maskIdentifier(userId),
                conversationId,
                streamId,
                model: currentModel,
                provider: currentProvider,
              });
              lifecycle!.finish(true);
            },
            // Cap this turn's own oversized tool payloads, then re-mark breakpoints.
            // stableBoundaryIndex is fixed for this request. See agentLoopPrepareStep.
            prepareStep: agentLoopPrepareStep(stableBoundaryIndex, { finishToolName: FINISH_TOOL_NAME, maxSteps: AGENT_MAX_STEPS, ...opts }),
            })
          },
        });

        // Billing reads the SUMMED usage / OpenRouter cost across every attempt.
        // Single onFinish → single consumeCredits → one hold settle: no double-charge,
        // but failed/partial attempts ARE billed (the provider charged us for them).
        agentRun = runResult;
        turnSkills.finished(serverAssistantMessageId, runResult.accumulatedSteps);

        // Durable server-side persistence — runs regardless of whether the client is still
        // connected. onFinish is coupled to the response stream and may never fire when the
        // mobile client backgrounds mid-stream (exactly the scenario #2065 fixed client-side
        // for this same route — recovery only helps if the server actually settled the row).
        // Mirrors chat/route.ts's execute-end block: unconditional, using whatever lifecycle
        // has buffered so far. onFinish, when it runs, refines this write with the richer SDK
        // responseMessage; when onFinish never runs, this write stands as the sole record.
        // See Server Stream Durability epic PR 2 — CodeRabbit review.
        {
          const bufferedParts = await lifecycle!.getParts();
          const aborted = isRunAborted({ agentRun, abortSignal });
          const payload = buildAssistantPersistencePayload(serverAssistantMessageId, bufferedParts);
          try {
            await saveTerminalGlobalAssistantMessage({
              messageId: serverAssistantMessageId,
              conversationId,
              userId,
              role: 'assistant',
              ...payload,
              status: aborted ? 'interrupted' : 'complete',
            });
            assistantMessagePersisted = true;
            // lastMessageAt bump: now inside the repository's save
            // transaction, alongside the rev counter — no separate write.
          } catch (e) {
            loggers.api.error('Global Assistant Chat API: execute-end persist failed', e as Error);
          }
        }
      },
      onFinish: async ({ responseMessage }) => {
        // Clean up abort controller from registry
        removeStream({ streamId });

        loggers.api.debug('Global Assistant Chat API: onFinish callback triggered for AI response', {});

        const messageId = serverAssistantMessageId;

        // Computed once and reused below (persist status + lifecycle.finish's aborted flag) so
        // the two can never disagree about whether this run was stopped.
        const aborted = isRunAborted({ agentRun, abortSignal });

        // Extract tool calls/results with safe defaults — responseMessage is absent on
        // exhausted/no-content runs, but usage settlement below still has to run.
        const extractedToolCalls = responseMessage ? extractToolCalls(responseMessage) : [];
        const extractedToolResults = responseMessage ? extractToolResults(responseMessage) : [];

        // Save the assistant message. Best-effort: persistence errors must NOT skip
        // usage/credit settlement below — that would leak the gate's hold. This is the
        // "refine with the richer SDK responseMessage" step — execute-end above already
        // terminalized the row unconditionally, so when responseMessage is absent there is
        // nothing richer to refine with and nothing left to do here.
        //
        // !lifecycle?.preAborted: the AI SDK always calls onFinish with a non-null
        // responseMessage (an empty {parts: []} shell when execute() wrote nothing), even for a
        // pre-aborted stream where the placeholder INSERT above was deliberately skipped. Without
        // this guard, the upsert would INSERT a brand-new phantom empty 'interrupted' row for a
        // request that never reached the model — see Server Stream Durability epic PR 2 review.
        if (responseMessage && !lifecycle?.preAborted) {
          try {
            const messageContent = extractMessageContent(responseMessage);

            loggers.api.debug('Global Assistant Chat API: Saving AI response message', {
              id: messageId,
              contentLength: messageContent.length,
              toolCallsCount: extractedToolCalls.length,
              toolResultsCount: extractedToolResults.length,
            });

            await saveTerminalGlobalAssistantMessage({
              messageId,
              conversationId,
              userId,
              role: 'assistant',
              content: messageContent,
              toolCalls: extractedToolCalls.length > 0 ? extractedToolCalls : undefined,
              toolResults: extractedToolResults.length > 0 ? extractedToolResults : undefined,
              // Same per-result cap as toolResults (CHAT-6), so the emit matches the stored row.
              uiMessage: capToolPartOutputs(responseMessage),
              status: aborted ? 'interrupted' : 'complete',
            });
            assistantMessagePersisted = true;

            // lastMessageAt bump: now inside the repository's save
            // transaction, alongside the rev counter — no separate write.
            loggers.api.debug('Global Assistant Chat API: AI response message saved to database', {});
          } catch (error) {
            loggers.api.error('Global Assistant Chat API: Failed to save AI response message', error as Error);
          }
        } else {
          loggers.api.debug('Global Assistant Chat API: no responseMessage — execute-end already terminalized this row', {});
        }

        // Usage + credit settlement ALWAYS runs after runAgentWithRetry completes —
        // regardless of whether a responseMessage was produced or persistence above
        // succeeded. trackUsage settles the gate's hold (holdId); skipping it on
        // exhausted/no-content runs or save failures would leak the hold (the route
        // already set holdHandedOff = true).
        //
        // Track detailed AI usage (tokens, cost, etc.).
        // ALWAYS log a row — even when the provider returns no usage metadata —
        // so the orphan-sweep can recover/bill it. Missing tokens mean a $0 cost
        // row, not a skipped one (which would silently front the spend).
        try {
          const duration = Date.now() - startTime;
          // Provider usage + cost, plus the step an abort interrupted (which the
          // provider charged for but reports no usage on) — see agentRunBillingFields.
          const { abortedStep, ...billing } = agentRunBillingFields({
            agentRun,
            model: currentModel,
            promptOverheadTokens: () => contextCalculation.systemPromptTokens + contextCalculation.toolDefinitionTokens,
          });

          await AIMonitoring.trackUsage({
            keySource: assistantKeySource,
            userId: userId!,
            provider: currentProvider,
            model: currentModel,
            source: 'chat',
            ...billing,
            duration,
            conversationId,
            messageId,
            // 'exhausted' = retry shell gave up (failure); clean/terminal = a real
            // completion. Cost still settles regardless (the provider charged us).
            success: agentRunSucceeded(agentRun),
            holdId,
            walletId: credit.walletId,
            contextMessages: contextCalculation.messageIds,
            contextSize: contextCalculation.totalTokens,
            systemPromptTokens: contextCalculation.systemPromptTokens,
            toolDefinitionTokens: contextCalculation.toolDefinitionTokens,
            conversationTokens: contextCalculation.conversationTokens,
            messageCount: contextCalculation.messageCount,
            wasTruncated: contextCalculation.wasTruncated,
            truncationStrategy: contextCalculation.truncationStrategy,
            metadata: {
              toolCallsCount: extractedToolCalls.length,
              toolResultsCount: extractedToolResults.length,
              isReadOnly: readOnlyMode,
              ...(abortedStep ? { abortedStep } : {}),
              retryAttempts: agentRun?.attempts,
              retryOutcome: agentRun?.finalOutcome,
              retryTerminalReason: agentRun?.terminalReason,
              timing: turnTimer.summary(),
            }
          });
        } catch (trackingError) {
          // ERROR, not debug. This call settles the credit HOLD — a failure here
          // leaves a reservation outstanding and the turn unbilled, which is a
          // money problem, not a diagnostic. The page surface has always logged
          // its twin at error; this one was invisible.
          loggers.api.error('Global Assistant: Could not track AI usage (stream aborted or failed)', trackingError as Error, {
            conversationId: maskIdentifier(conversationId),
            messageId: maskIdentifier(messageId),
            error: trackingError instanceof Error ? trackingError.message : 'Unknown error',
          });
        }

        // NOTE: daily per-call counting/broadcast removed — prepaid credits are
        // the sole volume limiter. The credit hold placed by the gate is settled
        // by the AIMonitoring.trackUsage call above (holdId threaded in), which
        // now also broadcasts the user's fresh balance — so no route-level emit
        // is needed for the header widget to update live.

        // Schedule compaction for the NEXT request (summarises old tail via after()).
        scheduleCompaction();

        // Reflect a user stop, including one that landed during inter-attempt backoff or
        // raced in after the loop broke (onAbort only fires while a streamText is live).
        // finish() is idempotent, so this is a no-op if onAbort already ran.
        lifecycle!.finish(aborted);
      },
    });

    loggers.api.debug('Global Assistant Chat API: Returning stream response', {});

    // The stream's onFinish now owns hold release (via AIMonitoring.trackUsage).
    holdHandedOff = true;


    return pumpAndRespond({ sdkStream, lifecycle: lifecycle!, streamId, request, channelId, conversationId, timer: turnTimer });

  } catch (error) {
    if (activeStreamId !== undefined) {
      removeStream({ streamId: activeStreamId });
    }
    // Captured before finish() as the most faithful snapshot. The hazard this guarded against
    // is gone — finish() used to delete the registry entry backing getBufferedParts(), so a
    // call afterwards saw an empty buffer; a finished channel keeps its ring, so getParts()
    // still returns real content either way.
    const bufferedPartsAtError = (lifecycle ? await lifecycle.getParts() : []);
    lifecycle?.finish(true);

    // Last-resort cleanup: something threw before onFinish ever got a chance to settle the
    // placeholder row (e.g. createUIMessageStream itself failed to construct). Without this,
    // the row is stuck at 'streaming' forever — excluded from every reader by default AND
    // rejected by edit/delete's 409 guard. Guarded by assistantMessagePersisted so this can
    // never downgrade an already-'complete'/'interrupted' row written earlier in the SAME
    // request. Best-effort: must not itself throw or block the error response.
    //
    // Requires `lifecycle` itself (not just `!lifecycle?.preAborted`) so this never fires for a
    // throw that happened INSIDE startGenerationExclusive's callback, before `lifecycle` is ever
    // assigned — e.g. takeOverConversationStreams or createStreamLifecycle failing (the
    // placeholder INSERT itself has its own try/catch and can no longer throw here). In that
    // window no placeholder row exists at all, so this upsert would INSERT a stray phantom
    // 'interrupted' row for a request that never started generating.
    if (!assistantMessagePersisted && cleanupContext && lifecycle && !lifecycle.preAborted) {
      try {
        const payload = buildAssistantPersistencePayload(cleanupContext.serverAssistantMessageId, bufferedPartsAtError);
        await saveTerminalGlobalAssistantMessage({
          messageId: cleanupContext.serverAssistantMessageId,
          conversationId: cleanupContext.conversationId,
          userId: cleanupContext.userId,
          role: 'assistant',
          ...payload,
          status: 'interrupted',
        });
      } catch (cleanupError) {
        loggers.api.error('Global Assistant Chat API: failed to terminalize placeholder row after error', cleanupError as Error);
      }
    }

    loggers.api.error('Global Assistant Chat API Error:', error as Error);

    return NextResponse.json({
      error: 'Failed to process chat request. Please try again.'
    }, { status: 500 });
  } finally {
    // Pre-generation early return or throw: the stream never took ownership, so
    // free the reservation now rather than waiting for the reconcile sweep.
    if (holdId && !holdHandedOff) void releaseHold(holdId).catch(() => {});
  }
}
