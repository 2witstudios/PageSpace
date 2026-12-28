import { toPersonalSubscriptionTier } from '@pagespace/lib/billing/subscription-tiers';
import { NextResponse } from 'next/server';
import { convertToModelMessages, generateText, stepCountIs, type ToolSet } from 'ai';
import { finishTool, FINISH_TOOL_NAME } from '@/lib/ai/tools/finish-tool';
import { finishWithReply, forceReplyStep } from '@/lib/ai/core/final-reply';
import { mergeToolSets } from '@/lib/ai/core/tool-utils';
import { filterToolsForMcpScope, filterToolsForImageGen, filterToolsForSandboxEnablement, filterToolsForAgentAccounts, filterToolsForLoginAccounts } from '@/lib/ai/core/tool-filtering';
import { hasUsableLoginAccount } from '@/lib/agent-accounts/login-account-availability';
import { authenticateRequestWithOptions, isAuthError, isMCPAuthResult, getAllowedDriveIds, isScopedMCPAuth, canPrincipalViewPage, canPrincipalEditPage, isPrincipalDriveMember } from '@/lib/auth';
import { checkChatPageScope } from '@/lib/auth/chat-page-scope';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { AIMonitoring, discardUsageOutcome } from '@pagespace/lib/monitoring/ai-monitoring';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const, requireCSRF: true };

/** The repository-wide id contract: what `createId()` (cuid2) produces. */
const CUID2_PATTERN = /^[a-z][a-z0-9]{1,31}$/;
import { createAIProvider, isProviderError, type ProviderRequest } from '@/lib/ai/core/provider-factory';
import { markManagedConversation, resolveModelKeySource, type ModelKeyDecision } from '@/lib/ai/core/model-key-source';
import { createByokUnavailableResponse } from '@/lib/ai/core/byok-responses';
import { toolModelContext } from '@/lib/ai/core/tool-model-context';
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import { addCallableToolsForTurn } from '@/lib/ai/core/callable-tool-surface';
import { buildTimestampSystemPrompt } from '@/lib/ai/core/timestamp-utils';
import { getUserTimezone } from '@/lib/ai/core/personalization-utils';
import { DEFAULT_PROVIDER, DEFAULT_MODEL, resolveProviderModel } from '@/lib/ai/core/ai-providers-config';
import { resolveGenerationAdmission } from '@/lib/ai/core/generation-admission';
import { createAdminRestrictedResponse, createSubscriptionRequiredResponse, requiresProSubscription } from '@/lib/subscription/rate-limit-middleware';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { supportsTemperature } from '@/lib/ai/core/model-capabilities';
import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { pages, drives } from '@pagespace/db/schema/core';
import { users } from '@pagespace/db/schema/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { messageRepository } from '@/lib/repositories/message-repository';
import { buildAssistantPersistencePayloadFromSteps, type AssistantPersistencePayload } from '@/lib/ai/core/persistAssistantParts';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { authorizePageConversation, type PageConversationAccess } from '@/lib/ai/core/authorize-page-conversation';
import { createId } from '@paralleldrive/cuid2';
import { canConsumeAI, resolveEntitlementTier } from '@pagespace/lib/billing/credit-gate';
import { agentCallSpend, resolvedSpend, spendDriveId } from '@pagespace/lib/billing/spend-target';
import { pinConversationSource } from '@pagespace/lib/billing/spend-resolution';
import { spendFallbackHeaders, spendFallbackNotice, type SpendFallbackNotice } from '@pagespace/lib/billing/spend-fallback';
import { isMeteringExempt } from '@pagespace/lib/ai/model-defaults';
import { MAX_CHAT_INFLIGHT } from '@pagespace/lib/billing/credit-pricing';
import { estimateChatHoldCentsForModel } from '@pagespace/lib/monitoring/chat-pricing';
import { releaseHold } from '@pagespace/lib/billing/credit-consume';
import { creditGateErrorResponse } from '@/lib/subscription/credit-gate-response';
import { capStepToolPayloads } from '@/lib/ai/core/cap-step-tool-payloads';
import { convertDbMessageToUIMessage } from '@/lib/ai/core/message-utils';
import { appendTurnContextToLastUserMessage } from '@/lib/ai/core/prompt-assembly';
import { lostSkillsNotice } from '@/lib/ai/tools/skill-tools';
import { consultedAgentSkillAccess } from '@/lib/commands/agent-skill-settings-loader';
import { lostSkillsIn } from '@pagespace/lib/ai/skill-loads';
import { createThinkingGuard } from '@/lib/ai/core/thinking-guard';

/**
 * Format tool execution results into human-readable text
 */
function formatToolExecutionResults(steps: unknown[]): string {
  const toolResults: string[] = [];

  steps.forEach((step) => {
    // Type guard for step structure
    if (typeof step === 'object' && step !== null) {
      const stepObj = step as Record<string, unknown>;

      if (Array.isArray(stepObj.toolCalls) && stepObj.toolCalls.length > 0) {
        stepObj.toolCalls.forEach((toolCall: unknown, callIndex: number) => {
          // Type guard for toolCall structure
          if (typeof toolCall === 'object' && toolCall !== null) {
            const toolCallObj = toolCall as Record<string, unknown>;

            // Skip internal control-flow tools
            if (toolCallObj.toolName === FINISH_TOOL_NAME) return;

            const toolResults = Array.isArray(stepObj.toolResults) ? stepObj.toolResults : [];
            const toolResult = toolResults[callIndex];

            // Format tool execution details
            let resultText = `**Tool Used: ${toolCallObj.toolName || 'Unknown Tool'}**`;

            // Add arguments if they exist and are meaningful
            if (typeof toolCallObj.args === 'object' && toolCallObj.args !== null) {
              const argKeys = Object.keys(toolCallObj.args);
              if (argKeys.length <= 3) {
                // Show compact args for simple calls
                resultText += `\nArguments: ${JSON.stringify(toolCallObj.args)}`;
              } else {
                // Show summary for complex calls
                resultText += `\nArguments: ${argKeys.length} parameters provided`;
              }
            }

            // Add tool result/output
            if (typeof toolResult === 'object' && toolResult !== null) {
              const toolResultObj = toolResult as Record<string, unknown>;
              if (toolResultObj.result) {
                if (typeof toolResultObj.result === 'string') {
                  // String results - truncate if very long
                  const resultStr = toolResultObj.result.length > 500
                    ? toolResultObj.result.substring(0, 500) + '...'
                    : toolResultObj.result;
                  resultText += `\nResult: ${resultStr}`;
                } else if (typeof toolResultObj.result === 'object' && toolResultObj.result !== null) {
                  // Object results - show summary or key fields
                  const resultData = toolResultObj.result as Record<string, unknown>;
                  if (resultData.success !== undefined) {
                    resultText += `\nResult: ${resultData.success ? 'Success' : 'Failed'}`;
                    if (typeof resultData.message === 'string') {
                      resultText += ` - ${resultData.message}`;
                    }
                    if (typeof resultData.summary === 'string') {
                      resultText += ` (${resultData.summary})`;
                    }
                  } else {
                    resultText += `\nResult: ${JSON.stringify(toolResultObj.result, null, 2)}`;
                  }
                }
              }
            } else {
              resultText += '\nResult: Tool executed successfully';
            }

            toolResults.push(resultText);
          }
        });
      }

      // Also check for text content in steps that might contain tool output descriptions
      if (Array.isArray(stepObj.content)) {
        stepObj.content.forEach((contentPart: unknown) => {
          if (typeof contentPart === 'object' && contentPart !== null) {
            const contentPartObj = contentPart as Record<string, unknown>;
            if (contentPartObj.type === 'text' && typeof contentPartObj.text === 'string' && contentPartObj.text.trim()) {
              // Only include if it's not just whitespace and adds meaningful info
              const text = contentPartObj.text.trim();
              if (text.length > 10 && !text.match(/^(I'll|Let me|I'm going to)/)) {
                toolResults.push(`**Generated Text**: ${text}`);
              }
            }
          }
        });
      }
    }
  });

  return toolResults.length > 0
    ? `\n\n--- Tool Execution Results ---\n${toolResults.join('\n\n')}`
    : '';
}

/**
 * Get configured AI model for agent using the centralized provider factory
 * Handles provider-specific setup and fallbacks
 */
async function getConfiguredModel(
  userId: string,
  agentConfig: { aiProvider?: string | null; aiModel?: string | null },
  drives: { driveId: string; agentDriveId: string },
  byok: { keySource: ModelKeyDecision; modelCall: { sessionId: string | null; conversationId: string } },
) {
  const { aiProvider, aiModel } = agentConfig;

  // Use default provider/model if agent doesn't have specific configuration
  const selectedProvider = aiProvider || DEFAULT_PROVIDER;
  const selectedModel = aiModel || DEFAULT_MODEL;

  const providerRequest: ProviderRequest = {
    selectedProvider,
    selectedModel,
  };

  // POL-8: the org of the drive the consultation runs in (its session's, where its spend is attributed, SPEND-7)
  // AND the org of the drive the agent lives in — the intersection of both allowlists (D-OW-64).
  // BYOK (ADR 0009): the SAME key decision the route's credit gate acted on.
  const providerResult = await createAIProvider(userId, providerRequest, {
    driveId: drives.driveId,
    contentDriveIds: [drives.agentDriveId],
    keySource: byok.keySource,
    modelCall: byok.modelCall,
  });

  if (isProviderError(providerResult)) {
    // An org-policy refusal keeps its status and policy so the route can answer 403 (POL-8), not a 500.
    throw Object.assign(new Error(providerResult.error), providerResult.code ? { orgPolicy: { status: providerResult.status, code: providerResult.code, policy: providerResult.policy } } : {});
  }

  return providerResult;
}

/**
 * Resolve a caller-supplied conversationId to the ONE decision that governs
 * reading it here — `authorizePageConversation`: owned-or-shared AND
 * belongs-to-this-page, plus the history-deleted refusal. Fetch and decision in
 * one step, so no call site can take the row without also taking the decision.
 *
 * `null` for an id that names no row, which the caller answers exactly as it
 * answers a refusal (see the 404 at the call site): an id-guessing caller must
 * not learn which of the two it hit.
 *
 * WHY THIS IS A FUNCTION rather than three lines inline at the call site:
 * CodeQL's `js/user-controlled-bypass` reports any request-derived branch
 * selector whose basic block dominates a call whose CALLEE NAME matches
 * /login|auth|verify/ — here `if (conversationId)` dominating
 * `authorizePageConversation` (alert #277). It is a name-and-dominance
 * heuristic, not a proof of a bypass, and there is no bypass to prove: the
 * decision is computed from the FETCHED row plus the session `userId`, the
 * caller controls only WHICH conversation is named, and `pageId` is the agent
 * page `canPrincipalViewPage` has already cleared. Dominance is per
 * control-flow graph, so giving the call its own function is what settles the
 * finding without weakening the check by a single condition.
 *
 * Two consequences worth keeping: this name must stay free of `auth`, `login`
 * and `verify` (the heuristic reads the callee name, so renaming this to
 * `authorize…` re-raises the alert while changing no behaviour), and the
 * decision itself must stay in `authorize-page-conversation.ts` — inlining it
 * back into the route would re-raise it too.
 */
async function resolveRequestedConversation(
  conversationId: string,
  { userId, pageId }: { userId: string; pageId: string },
): Promise<PageConversationAccess | null> {
  const requested = await conversationRepository.getConversation(conversationId);
  if (!requested) return null;
  return authorizePageConversation(requested, { userId, pageId });
}

/**
 * POST /api/ai/page-agents/consult
 * Consult another AI agent in the workspace for specialized knowledge or assistance
 */
export async function POST(request: Request) {
  // Credit-gate reservation, released when usage is billed below. Hoisted so the
  // finally can free it on any pre-generation early return/throw after the gate.
  let holdId: string | undefined;
  // The wallet the hold was placed on, threaded to settlement with it (WAL-5).
  let walletId: string | undefined;
  let holdHandedOff = false;
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'page_agent', resourceId: 'consult', details: { reason: 'auth_failed', method: 'POST', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const userId = auth.userId;

    const body = await request.json();
    const { agentId, question, context, conversationId, newConversationId, sessionDriveId } = body;

    if (!agentId || !question) {
      return NextResponse.json(
        { error: 'agentId and question are required' },
        { status: 400 }
      );
    }

    // `conversationId` CONTINUES an existing conversation; `newConversationId`
    // CREATES one at an address the caller chose. Asking for both is a
    // contradiction, not something to resolve by precedence — silently
    // preferring one would write the turn somewhere the caller did not name.
    if (conversationId && newConversationId) {
      return NextResponse.json(
        { error: 'Pass conversationId to continue a conversation or newConversationId to start one, not both' },
        { status: 400 }
      );
    }

    // Caller-supplied ids must be CUID2, the repository-wide id contract —
    // every id this system mints comes from `createId()`. Validating the shape
    // is what stops a caller-addressed conversation from persisting an address
    // no other part of the system would ever produce (an oversized string, a
    // path fragment, a foreign uuid), which is cheap to refuse here and
    // awkward to reason about once it is a row.
    if (newConversationId !== undefined && (typeof newConversationId !== 'string' || !CUID2_PATTERN.test(newConversationId))) {
      return NextResponse.json(
        { error: 'newConversationId must be a CUID2 identifier' },
        { status: 400 }
      );
    }

    // SPEND-7: the drive of the session this consultation is called from, when the caller runs in
    // one elsewhere (an agent working in drive A consulting an agent that lives in drive B). It is
    // a claim until the caller's own membership of that drive is checked below; a drive they
    // cannot use is refused, never silently swapped for the agent's.
    if (sessionDriveId !== undefined && (typeof sessionDriveId !== 'string' || sessionDriveId.length === 0)) {
      return NextResponse.json(
        { error: 'sessionDriveId must be a drive id' },
        { status: 400 }
      );
    }

    // Get the agent page and verify it exists
    const [agent] = await db
      .select()
      .from(pages)
      .where(eq(pages.id, agentId));

    if (!agent) {
      return NextResponse.json(
        { error: `Agent with ID "${agentId}" not found` },
        { status: 404 }
      );
    }

    // Verify it's an AI_CHAT page
    if (agent.type !== 'AI_CHAT') {
      return NextResponse.json(
        { error: `Page "${agentId}" is not an AI agent` },
        { status: 400 }
      );
    }

    // Check MCP page scope
    const scopeError = await checkChatPageScope(auth, agentId);
    if (scopeError) {
      auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'page_agent', resourceId: agentId, details: { reason: 'mcp_page_scope_denied', action: 'consult', method: 'POST' }, riskScore: 0.5 });
      return scopeError;
    }

    // Check view permissions
    const canView = await canPrincipalViewPage(auth, agentId);
    if (!canView) {
      auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'page_agent', resourceId: agentId, details: { reason: 'no_view_permission', action: 'consult', method: 'POST' }, riskScore: 0.5 });
      return deniedResponse(actorFromAuth(auth), agentId, NextResponse.json(
        { error: 'Insufficient permissions to consult this agent' },
        { status: 403 }
      ));
    }

    // Prepaid credit gate: block out-of-credits users before any model invocation.
    // Safe in billing-disabled deployments (returns unlimited) and lazy-inits balances.
    const [gateUser] = await db
      .select({ subscriptionTier: users.subscriptionTier, role: users.role })
      .from(users)
      .where(eq(users.id, userId));

    // Resolve the provider that will ACTUALLY run (mirrors getConfiguredModel below):
    // an agent configured with `glm` + an invalid model resolves to the metered
    // default, so both the admin gate and the credit gate must key off this, not the
    // raw agent config.
    const { provider: effectiveProvider, model: effectiveModel } = resolveProviderModel(agent.aiProvider, agent.aiModel);
    const consumerTier = toPersonalSubscriptionTier(gateUser?.subscriptionTier);

    // SPEND-7: a consultation spends in the drive of the session it runs in — the drive the caller
    // names as its session (once its membership is checked), else its own conversation on the
    // agent's page, whose session is the agent's drive. A continued conversation carries its stored
    // source (SPEND-3) only in its own drive; the gate reads it only when the caller owns that
    // conversation, so an id not yet vetted here names nothing.
    if (typeof sessionDriveId === 'string' && !(await isPrincipalDriveMember(auth, sessionDriveId))) {
      auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'drive', resourceId: sessionDriveId, details: { reason: 'session_drive_denied', action: 'consult', method: 'POST' }, riskScore: 0.5 });
      return NextResponse.json(
        { error: 'sessionDriveId names a drive you cannot use' },
        { status: 403 }
      );
    }
    // The address this consult writes to (see the persistence notes below), known before the
    // gate so a new conversation's preselected source can be pinned once it exists (SPEND-3).
    const activeConversationId: string = conversationId || newConversationId || createId();
    let spend = agentCallSpend({
      agentDriveId: agent.driveId,
      conversationId: activeConversationId,
      clientThreadDriveId: null,
      namedSessionDriveId: typeof sessionDriveId === 'string' ? sessionDriveId : null,
    });
    // The drive the consultation runs in: its spend, its usage attribution and its org's model
    // policy (POL-8) all follow the session, never merely the drive the agent page lives in.
    const sessionDrive = spendDriveId(spend) ?? agent.driveId;
    let conversationSourceWalletId: string | undefined;

    // BYOK (ADR 0009): whose key this consultation runs on, decided ONCE (same provider and drives the
    // gate and the factory use) for the gate, the provider and billing. On the person's own OpenRouter
    // key there is no hold and no charge.
    const keyDecision = await resolveModelKeySource({ userId, provider: effectiveProvider, driveId: sessionDrive, contentDriveIds: [agent.driveId], conversationId: activeConversationId });
    if (keyDecision.source === 'refused') return createByokUnavailableResponse();
    const ownKey = keyDecision.source === 'user_key';

    // The SHARED entitlement decision a chat turn applies (generation-admission.ts): an
    // admin-only provider is a role block (a viewer of a glm-configured shared agent must
    // never consume the admin subscription), a paid-tier model a tier block — for the tier
    // of whoever funds this call (WAL-8, POL-8), as the spend resolution names it.
    const admission = resolveGenerationAdmission({
      provider: effectiveProvider,
      model: effectiveModel,
      subscriptionTier: await resolveEntitlementTier(userId, consumerTier, spend),
      isAdmin: gateUser?.role === 'admin',
      requiresProSubscription,
      ownKey,
    });
    if (!admission.allowed) {
      auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'page_agent', resourceId: agentId, details: { reason: admission.reason, provider: effectiveProvider, action: 'consult', method: 'POST' }, riskScore: 0.5 });
      return admission.reason === 'provider_admin_only' ? createAdminRestrictedResponse() : createSubscriptionRequiredResponse();
    }

    // Metering-exempt providers (admin Z.ai Coder Plan) bill on a flat-rate external
    // subscription, so skip the gate entirely — no hold, no balance check — and never
    // debit at settle (see isMeteringExempt in trackAIUsage).
    // SPEND-4: a drive rule that moved the call to another source is reported in the answer
    // (`spendFallback` and the X-Spend-Fallback-* headers), never applied silently.
    let spendFallback: SpendFallbackNotice | null = null;
    if (!isMeteringExempt(effectiveProvider) && !ownKey) {
      const creditGate = await canConsumeAI(userId, consumerTier, {
        spend,
        estCostCents: estimateChatHoldCentsForModel(agent.aiModel ?? undefined),
        maxInFlight: MAX_CHAT_INFLIGHT,
      });
      if (!creditGate.allowed) {
        loggers.api.warn('Agent consultation: AI credit gate denied', { userId, agentId, reason: creditGate.reason });
        return creditGateErrorResponse(creditGate.reason, creditGate.refusal);
      }
      // The gate's reservation for this call, released when usage is billed below.
      holdId = creditGate.holdId;
      walletId = creditGate.walletId;
      // WAL-8 (D-OW-64): the plan is judged again on the tier of the source the gate actually
      // HELD — the pre-read above can judge a source the gate then moved off (a wallet drained in
      // between, a rule's fallback). A refusal frees the hold in the finally and charges nothing.
      if (creditGate.entitlementTier !== undefined) {
        const held = resolveGenerationAdmission({
          provider: effectiveProvider,
          model: effectiveModel,
          subscriptionTier: creditGate.entitlementTier,
          isAdmin: gateUser?.role === 'admin',
          requiresProSubscription,
        });
        if (!held.allowed) {
          auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'page_agent', resourceId: agentId, details: { reason: held.reason, provider: effectiveProvider, action: 'consult', method: 'POST', stage: 'held_source' }, riskScore: 0.5 });
          return held.reason === 'provider_admin_only' ? createAdminRestrictedResponse() : createSubscriptionRequiredResponse();
        }
      }
      spend = resolvedSpend(spend, creditGate.spendSource, creditGate.fallbackFromWalletId);
      spendFallback = spendFallbackNotice(creditGate);
      conversationSourceWalletId = creditGate.conversationSourceWalletId;
    }

    // Get the drive information for context awareness
    const [drive] = await db
      .select()
      .from(drives)
      .where(eq(drives.id, agent.driveId));

    // Get agent configuration
    const systemPrompt = agent.systemPrompt || 'You are a helpful AI assistant.';
    const enabledTools = agent.enabledTools || [];

    // Persistent conversation support (parity with the internal ask_agent tool):
    // `conversationId` continues that exact conversation; `newConversationId`
    // starts one at an address the CALLER chose; neither mints a fresh id here.
    //
    // WHY A CALLER MAY NAME THE ADDRESS. This route runs to completion whether
    // or not its caller is still listening — nothing here reads
    // `request.signal`, and a consult is billed and persisted regardless. When
    // the id was always minted here and returned only in the 200 body, a
    // caller whose client deadline expired never learned where its own answer
    // had been written: work paid for and unreachable. Letting the caller name
    // the conversation up front makes an abandoned consult recoverable through
    // GET .../conversations/:id/messages.
    //
    // The collision refusal is deliberately NOT folded into `conversationId`'s
    // 404: that answers "unknown id" and "someone else's id" identically so an
    // id-guessing caller learns nothing, and accepting unknown ids there as
    // "create" would have converted it into an existence oracle for every
    // conversation id. A caller-supplied NEW id that is already taken is
    // refused with 409 — which does reveal that this one id is taken, accepted
    // knowingly: the caller supplied the id itself, and the alternative
    // (appending this turn to whatever conversation already lives there,
    // possibly another user's) is categorically worse.
    //
    // THE RESERVATION IS THE INSERT, never a preceding SELECT. `createConversation`
    // inserts with `onConflictDoNothing().returning()` and reports 'exists'
    // when the row was not written — including when a concurrent first-write
    // won the race (see its doc comment). A read-then-write check here would
    // be a TOCTOU: two callers submitting the same id both observe no row,
    // both proceed, and the loser persists and bills its turns inside the
    // winner's private conversation — exposing its prompt and answer to the
    // winner, which is precisely what this refusal exists to prevent. So the
    // outcome of the write is the decision, and it is only ever safe to ignore
    // it for an id this route minted itself.
    // Eagerly ensure a conversations row exists so this conversation is
    // listable via GET .../conversations, which joins against `conversations`
    // to scope results to their owner (mirrors apps/web/src/app/api/ai/chat/route.ts).
    // Without this, messages are persisted but the conversation itself is
    // invisible to list_conversations.
    // NOT wrapped in a catch. A rejection here is a repository failure — a
    // database outage, a deadlock — not a collision, and swallowing it would
    // report 409 "that id already exists" for an id nothing has ever taken,
    // handing the caller retry guidance that cannot work. Let it reach the
    // outer handler as a 500, which is both true and retryable. 409 is reserved
    // for the repository's own explicit non-created outcomes.
    const createOutcome = await conversationRepository.createConversation(activeConversationId, userId, agentId);
    if (createOutcome === 'created' && conversationSourceWalletId) {
      await pinConversationSource({ userId, conversationId: activeConversationId, driveId: sessionDrive, walletId: conversationSourceWalletId });
    }

    if (newConversationId && createOutcome !== 'created') {
      auditRequest(request, {
        eventType: 'authz.access.denied',
        userId,
        resourceType: 'conversation',
        resourceId: newConversationId,
        details: { reason: 'consult_new_conversation_id_taken', action: 'consult', method: 'POST', outcome: createOutcome },
        riskScore: 0.4,
      });
      return NextResponse.json(
        { error: 'A conversation with that id already exists; use conversationId to continue it' },
        { status: 409 }
      );
    }

    // HISTORY IS CONVERSATION-SCOPED, ALWAYS. A consult sees exactly the
    // conversation it is writing to, and nothing else.
    //
    // It did not used to. The no-conversationId path wrote to a brand-new
    // conversation while READING this caller's 10 most recent messages across
    // ALL their conversations on this agent — so consecutive one-shot consults
    // silently saw each other, producing conversation rows that were each
    // individually incomplete and collectively overlapping, and an agent that
    // recognised a question it had supposedly never been asked. Writes were
    // conversation-scoped; reads were page-scoped; the two disagreed.
    //
    // It also broke the parity this route is otherwise held to: the internal
    // `ask_agent` tool (agent-communication-tools.ts) loads history ONLY when
    // given a conversationId and starts empty otherwise. Two entry points to
    // the same consultation, deliberately matched on their step budget, were
    // handing the same agent different context. Empty is the side that matches,
    // and it is the side that makes continuity explicit: you pass a
    // conversationId or you get a fresh agent.
    //
    // Reads the UNIFIED `messages` table since the message-table merge (epic
    // "Agent-Session Single Source of Truth", Phase 4 / D6). Page scope moved
    // from `chat_messages.pageId` to the repository's join through
    // `conversations`; `chat_messages` was DROPPED by migration 0253 — no dual
    // write, no revert path. Excludes 'streaming' placeholders (empty,
    // mid-flight rows) — see Server Stream Durability epic PR 2.
    //
    // `canPrincipalViewPage` above answers "may you use this AGENT", never "is
    // this CONVERSATION yours" — which is why the surviving branch runs
    // `authorizePageConversation` before reading a single row.
    let historyMessages: Awaited<ReturnType<typeof messageRepository.getPageConversationMessages>>;
    if (conversationId) {
      // The same decision `page-chat-turn` runs before it will append a turn to
      // a caller-supplied conversation: owned-or-shared AND belongs-to-this-page.
      // `null` here means the id named no row — refused identically, see below.
      const access = await resolveRequestedConversation(conversationId, { userId, pageId: agentId });
      if (!access?.allowed) {
        auditRequest(request, {
          eventType: 'authz.access.denied',
          userId,
          resourceType: 'conversation',
          resourceId: conversationId,
          details: { reason: 'consult_conversation_not_readable', action: 'consult', method: 'POST' },
          riskScore: 0.6,
        });
        // Same shape whether the id names nothing or names someone else's
        // thread — an id-guessing caller learns nothing either way.
        return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
      }
      // Scoped to this conversation only, in chronological order.
      historyMessages = await messageRepository.getPageConversationMessages(agentId, conversationId);
    } else {
      // A new conversation — caller-addressed or freshly minted — starts with
      // no prior context. See the block comment above for why this is empty
      // rather than a cross-conversation window.
      historyMessages = [];
    }

    // Build conversation messages (exclude system - handled separately)
    const conversationMessages = [];

    // Add recent conversation context if available
    for (const msg of historyMessages) {
      if (msg.content) {
        conversationMessages.push({
          role: msg.role,
          content: msg.content
        });
      }
    }

    // Add the consultation question with context
    const consultationMessage = context
      ? `Context: ${context}\n\nQuestion: ${question}`
      : question;

    conversationMessages.push({
      role: 'user',
      content: consultationMessage
    });

    // BYOK (ADR 0009 I10): the conversation is the caller's (checked above) and the gate admitted the call: a managed
    // consult marks it now, before its question (which may carry an org's context) is saved.
    if (keyDecision.source === 'managed') await markManagedConversation(activeConversationId);

    // Persist the question immediately so it survives even if generation fails below.
    const userMessageId = createId();
    await messageRepository.savePageMessage({
      messageId: userMessageId,
      pageId: agentId,
      conversationId: activeConversationId,
      userId,
      role: 'user',
      content: consultationMessage,
    });

    // Get configured AI model for agent
    let model;
    let resolvedProvider = agent.aiProvider || DEFAULT_PROVIDER;
    let resolvedModelName = agent.aiModel || DEFAULT_MODEL;
    try {
      const providerResult = await getConfiguredModel(userId, {
        aiProvider: agent.aiProvider,
        aiModel: agent.aiModel
      }, { driveId: sessionDrive, agentDriveId: agent.driveId }, {
        keySource: keyDecision,
        modelCall: { sessionId: auth.tokenType === 'session' ? auth.sessionId : null, conversationId: activeConversationId },
      });
      model = providerResult.model;
      resolvedProvider = providerResult.provider;
      resolvedModelName = providerResult.modelName;
    } catch (providerError) {
      const refused = (providerError as { orgPolicy?: { status: number; code: string; policy?: string } }).orgPolicy;
      if (refused) {
        return NextResponse.json({ error: (providerError as Error).message, code: refused.code, policy: refused.policy }, { status: refused.status });
      }
      loggers.api.error('Agent consultation provider setup error:', providerError as Error);
      return NextResponse.json(
        { error: `Failed to configure AI provider: ${providerError instanceof Error ? providerError.message : String(providerError)}` },
        { status: 500 }
      );
    }

    // Fetch user timezone for timezone-aware tool execution
    const userTimezone = await getUserTimezone(userId);

    // Edit access is the gate page chat applies before it runs this agent as itself (see chatSource below).
    const callerMayRunAsAgent = await canPrincipalEditPage(auth, agentId);

    // The id the answer is persisted under below, minted now so the tools can name it: notify_user
    // links the reply it is announcing, in the conversation it lives in (SLP-1.5).
    const assistantMessageId = createId();

    // Build execution context for tool execution
    const executionContext: ToolExecutionContext = {
      userId,
      accessActor: actorFromAuth(auth),
      timezone: userTimezone,
      // POL-8: the tools are judged by the model this run resolved (an agent with no model runs the default).
      // BYOK: and whose key it runs on, so a run on the person's own key reads no org drive (ADR 0009 I6).
      ...toolModelContext({ provider: resolvedProvider, modelName: resolvedModelName, keySource: ownKey ? 'user_key' : 'managed' }),
      // SLP-1.5: the conversation this turn is persisted in, never a stand-in. The conversation-bound
      // tools (schedule_wakeup, watch, notify_user, the session and sandbox tools) resolve it as a real
      // row; a synthetic id here made schedule_wakeup refuse "this conversation no longer exists".
      conversationId: activeConversationId,
      // Who the turn runs as. A caller who may EDIT the agent page is the one page chat lets run this
      // agent (page-chat-turn.ts refuses everyone else), so for them the turn carries the agent exactly
      // as a page chat does: the wakeup tools bind to this agent's conversation, notify_user names it,
      // and the actor gates judge this agent. A caller with view access only keeps running the tools as
      // themself, as consult always has: carrying the agent for them would hand a viewer the agent's
      // drive reach (review of #3074). Their conversation-bound tools refuse, as before.
      // The reply notify_user may announce goes with it: without the agent there is no agent message to
      // announce, and notify_user would send it as the Global Assistant. Without the id it refuses.
      ...(callerMayRunAsAgent
        ? { chatSource: { type: 'page' as const, agentPageId: agent.id, agentTitle: agent.title }, assistantMessageId }
        : {}),
      creditSpend: { spend, walletId },
      locationContext: {
        currentPage: {
          id: agent.id,
          title: agent.title,
          type: agent.type,
          path: `/${agent.title}` // Simplified path
        },
        currentDrive: drive ? {
          id: drive.id,
          name: drive.name,
          slug: drive.slug
        } : undefined
      },
      // Bind tool execution to the MCP token's drive scope and RBAC role so a
      // scoped token cannot reach drives outside its scope — or exceed its own
      // membership role — via the agent's broader ACL.
      mcpAllowedDriveIds: getAllowedDriveIds(auth),
      mcpTokenId: isMCPAuthResult(auth) ? auth.tokenId : undefined,
    };

    // Hide account-level-only tools (e.g. create_drive) from a drive-scoped MCP token's tool list.
    // Image generation is in an ADMIN-ONLY rollout and is exposed solely through the
    // chat route's explicit toggle — never through agent-to-agent consult.
    const scopedPageSpaceTools = filterToolsForImageGen(
      filterToolsForMcpScope(pageSpaceTools, isScopedMCPAuth(auth)),
      false,
    );

    // Filter tools based on agent's enabled tools, then apply the per-agent
    // SANDBOX SWITCH (issue #2460). The allowlist is the agent owner's list of
    // what their agent may do; `pages.sandboxEnabled` is whether the sandbox
    // families are on the table at all, and it strips them whatever the
    // allowlist says. This route assembled its own set and asked only the first
    // question, so an agent with the switch off was handed the session/shell
    // family here while the same agent in a page chat correctly saw none of it.
    const allowedTools = Array.isArray(enabledTools) && enabledTools.length > 0
      ? Object.fromEntries(
          Object.entries(scopedPageSpaceTools).filter(([toolName]) =>
            enabledTools.includes(toolName)
          )
        )
      : {};
    const sandboxed = filterToolsForSandboxEnablement(
      allowedTools,
      Boolean(agent.sandboxEnabled),
    );
    // The agent-account tools need the credential plane, and browser_login a website login this caller can use
    // within their credential ceiling — as on every other surface.
    const accountTools = filterToolsForAgentAccounts(sandboxed);
    const availableTools =
      'browser_login' in accountTools
        ? filterToolsForLoginAccounts(accountTools, await hasUsableLoginAccount({ actor: actorFromAuth(auth), owner: { kind: 'agent_page', agentPageId: agentId }, allowedDriveIds: getAllowedDriveIds(auth) }))
        : accountTools;

    // Saved callable tools (tool__<name>), only where bash survived the gates above.
    const withSavedTools = await addCallableToolsForTurn({
      tools: availableTools as ToolSet,
      allowlist: Array.isArray(enabledTools) ? enabledTools : [],
      actor: actorFromAuth(auth),
      driveId: agent.driveId,
    });

    // INTEGRATION TOOLS: resolve and merge integration tools for this agent
    let toolsForRun: Record<string, unknown> = withSavedTools;
    let integrationToolCount = 0;
    try {
      const { resolvePageAgentIntegrationTools } = await import('@/lib/ai/core/integration-tool-resolver');
      const integrationTools = await resolvePageAgentIntegrationTools({
        agentId,
        actor: actorFromAuth(auth),
        driveId: agent.driveId,
        currentTools: availableTools,
        // A consult has no drive in view: an Imago agent gets user-level integrations only.
        contextDriveId: null,
        allowedDriveIds: getAllowedDriveIds(auth),
      });
      integrationToolCount = Object.keys(integrationTools).length;
      if (integrationToolCount > 0) {
        toolsForRun = mergeToolSets(toolsForRun as Parameters<typeof mergeToolSets>[0], integrationTools);
      }
    } catch (error) {
      loggers.api.error('Agent consultation: failed to resolve integration tools', error as Error);
    }

    // The agent's own skills, whoever asks: a caller who may only view it carries no chatSource, and
    // load_skill would read that as a run with no agent behind it, which may load any skill (#3554).
    executionContext.skillAccess = await consultedAgentSkillAccess(agent, { userId, toolNames: Object.keys(toolsForRun) });

    // Generate response using the AI model
    let responseText = '';
    // The run's tool record, persisted with the answer so conversations.read shows what it did.
    let persistedRun: AssistantPersistencePayload | null = null;
    try {
      // Build enhanced system prompt with drive context awareness
      let enhancedSystemPrompt = `${systemPrompt}\n\n${buildTimestampSystemPrompt(userTimezone)}`;

      if (drive) {
        enhancedSystemPrompt += `\n\nCONTEXT AWARENESS:\n`;
        enhancedSystemPrompt += `• Current Drive: ${drive.name} (${drive.slug})\n`;
        enhancedSystemPrompt += `• Drive ID: ${drive.id}\n`;
        enhancedSystemPrompt += `\nYou are operating within this drive. Use this drive ID (${drive.id}) as the default when using tools like list_pages, create_page, etc. unless explicitly told otherwise.`;
      }

      loggers.api.debug('Starting agent consultation with tools', {
        agentId,
        agentTitle: agent.title,
        toolsEnabled: Array.isArray(enabledTools) ? enabledTools.length : 0,
        availableToolsCount: Object.keys(availableTools).length,
        integrationToolCount,
        totalToolsForRun: Object.keys(toolsForRun).length,
        enabledToolsList: enabledTools,
        hasDriveContext: !!drive
      });

      const tempSupported = await supportsTemperature(resolvedModelName, resolvedProvider);

      // Earlier turns are replayed as text alone, so no skill they loaded is still in what the
      // model receives: say which ones, on the question itself.
      const earlierTurns = await Promise.all(
        historyMessages.filter((msg) => msg.toolResults).map(convertDbMessageToUIMessage),
      );
      const sentMessages = appendTurnContextToLastUserMessage(
        await convertToModelMessages(conversationMessages.filter(m => m.role !== 'system').map(m => ({
          role: m.role as 'user' | 'assistant' | 'system',
          content: m.content,
          parts: [{ type: 'text', text: m.content }]
        }))),
        await lostSkillsNotice(lostSkillsIn(earlierTurns, new Set()), executionContext, Object.keys(toolsForRun)),
      );

      const thinkingGuard = createThinkingGuard();
      const result = Object.keys(toolsForRun).length > 0
        ? await generateText({
            model,
            system: enhancedSystemPrompt,
            messages: sentMessages,
            tools: { ...toolsForRun, ...finishTool },
            toolChoice: 'auto',
            ...(tempSupported ? { temperature: 0.7 } : {}),
            maxRetries: 3,
            experimental_context: executionContext,
            // 20, not 100 — matches the internal ask_agent tool's sub-agent step
            // budget (agent-communication-tools.ts) since this route enables the
            // same ask_agent tool and must not allow a far larger budget for an
            // externally/MCP-triggered call than an internally-triggered one.
            stopWhen: [finishWithReply(FINISH_TOOL_NAME), stepCountIs(20)],
            // Per-step cap: history is prepared once, but this loop runs many model
            // calls, so one run's oversized tool payloads would otherwise accumulate
            // for its whole duration (#2461 — see cap-step-tool-payloads.ts).
            prepareStep: ({ messages: stepMessages, steps, model: stepModel }) => ({
              messages: thinkingGuard(capStepToolPayloads(stepMessages), stepModel),
              // After a silent finish call, force one text-only reply step (see final-reply.ts).
              ...forceReplyStep(steps, FINISH_TOOL_NAME),
            }),
            onStepFinish: ({ toolCalls, toolResults, text }) => {
              loggers.api.debug('Agent tool execution step completed', {
                agentId,
                toolCallsCount: toolCalls?.length || 0,
                toolCallNames: toolCalls?.map(tc => tc.toolName) || [],
                toolResultsCount: toolResults?.length || 0,
                stepText: text?.substring(0, 100) || 'No text'
              });
            }
          })
        : await generateText({
            model,
            system: enhancedSystemPrompt,
            messages: sentMessages,
            ...(tempSupported ? { temperature: 0.7 } : {}),
            maxRetries: 3,
            experimental_context: executionContext,
            stopWhen: stepCountIs(100),
          });

      // Enhanced debugging: Log the complete result structure
      loggers.api.debug('Agent consultation result structure', {
        agentId,
        hasText: !!result.text,
        textLength: result.text?.length || 0,
        textPreview: result.text?.substring(0, 100) || 'No text',
        hasSteps: !!result.steps,
        stepsCount: result.steps?.length || 0,
        stepsStructure: result.steps?.map((step, i) => ({
          stepIndex: i,
          hasToolCalls: !!step.toolCalls,
          toolCallsCount: step.toolCalls?.length || 0,
          hasToolResults: !!step.toolResults,
          toolResultsCount: step.toolResults?.length || 0,
          hasContent: !!step.content,
          contentPartsCount: step.content?.length || 0
        })) || []
      });

      // Extract response text with tool execution results
      // Collect text from all steps — result.text only returns the final step,
      // which may be empty if the model's last action was calling the finish tool
      responseText = result.steps?.map(s => s.text).filter(Boolean).join('') || '';
      persistedRun = buildAssistantPersistencePayloadFromSteps(assistantMessageId, result.steps);

      // Enhanced: Include tool execution results for complete MCP responses
      if (result.steps && result.steps.length > 0) {
        loggers.api.debug('Processing tool execution results', {
          agentId,
          stepsCount: result.steps.length,
          originalTextLength: result.text?.length || 0
        });

        const toolExecutionSummary = formatToolExecutionResults(result.steps);

        loggers.api.debug('Tool execution summary generated', {
          agentId,
          summaryLength: toolExecutionSummary?.length || 0,
          summaryPreview: toolExecutionSummary?.substring(0, 200) || 'No summary generated'
        });

        if (toolExecutionSummary) {
          responseText = responseText
            ? `${responseText}${toolExecutionSummary}`
            : toolExecutionSummary.replace(/^\n\n/, ''); // Remove leading newlines if no initial text

          loggers.api.info('Enhanced agent response with tool execution results', {
            agentId,
            originalTextLength: result.text?.length || 0,
            enhancedTextLength: responseText.length,
            toolSteps: result.steps.length,
            finalResponsePreview: responseText.substring(0, 300)
          });
        } else {
          loggers.api.warn('No tool execution summary generated despite having steps', {
            agentId,
            stepsCount: result.steps.length,
            stepsPreview: result.steps.map(step => ({
              hasToolCalls: !!step.toolCalls,
              toolCallsCount: step.toolCalls?.length || 0,
              hasToolResults: !!step.toolResults,
              hasContent: !!step.content
            }))
          });
        }
      } else {
        loggers.api.debug('No tool execution steps found', {
          agentId,
          hasSteps: !!result.steps,
          stepsCount: result.steps?.length || 0,
          originalTextLength: result.text?.length || 0
        });
      }

      // Check for tool execution errors
      const toolErrors = result.steps?.flatMap(step =>
        step.content?.filter(part => part.type === 'tool-error') || []
      ) || [];

      if (toolErrors.length > 0) {
        loggers.api.warn('Agent consultation tool execution errors:', {
          agentId,
          errors: toolErrors,
        });
      }
      // Track AI usage. This is a tool loop (stepCountIs(20) when tools are
      // enabled); use totalUsage so every round-trip is billed, not just the
      // final step.
      const usage = result.totalUsage;
      discardUsageOutcome(AIMonitoring.trackUsage({
        keySource: keyDecision.source,
        userId,
        provider: resolvedProvider,
        model: resolvedModelName,
        source: 'page_agent',
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        totalTokens: usage?.totalTokens ?? (usage ? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)) : undefined),
        pageId: agentId,
        driveId: sessionDrive,
        // The conversation the call answers: what keeps it on PageSpace's key once it ran there (ADR 0009 I10).
        conversationId: activeConversationId,
        success: true,
        holdId,
        walletId,
      }));
      // trackUsage owns the hold release from here.
      holdHandedOff = true;
    } catch (aiError) {
      loggers.api.error('Agent consultation AI generation error:', aiError as Error);
      // A tool may already have handed out `assistantMessageId` (notify_user links it) before the run
      // failed. Record the reply as interrupted under that id, as page chat terminalizes its placeholder,
      // so a notification never opens a message that does not exist. Best-effort: the 500 stands.
      try {
        await messageRepository.savePageMessage({
          messageId: assistantMessageId,
          pageId: agentId,
          conversationId: activeConversationId,
          userId: null,
          role: 'assistant',
          content: '',
          status: 'interrupted',
        });
      } catch (persistError) {
        loggers.api.error('Agent consultation: failed to record the interrupted reply', persistError as Error);
      }
      return NextResponse.json(
        { error: `Failed to generate response from agent: ${aiError instanceof Error ? aiError.message : String(aiError)}` },
        { status: 500 }
      );
    }

    // Persist the answer so the conversation can be continued via conversationId.
    await messageRepository.savePageMessage({
      messageId: assistantMessageId,
      pageId: agentId,
      conversationId: activeConversationId,
      userId: null,
      role: 'assistant',
      content: responseText,
      ...(persistedRun && {
        toolCalls: persistedRun.toolCalls,
        toolResults: persistedRun.toolResults,
        uiMessage: persistedRun.uiMessage,
      }),
    });

    loggers.api.info('Agent consultation completed', {
      agentId,
      agentTitle: agent.title,
      questionLength: question.length,
      responseLength: responseText.length,
      userId
    });

    auditRequest(request, { eventType: 'data.write', userId, resourceType: 'page_agent', resourceId: agentId, details: {
      action: 'consult_agent',
    } });

    return NextResponse.json({
      success: true,
      agent: {
        id: agent.id,
        title: agent.title,
        systemPrompt: systemPrompt.substring(0, 100) + (systemPrompt.length > 100 ? '...' : ''),
        provider: agent.aiProvider || 'default',
        model: agent.aiModel || 'default',
        enabledToolsCount: Array.isArray(enabledTools) ? enabledTools.length : 0
      },
      question,
      response: responseText,
      context: context || null,
      conversationId: activeConversationId,
      spendFallback,
      metadata: {
        conversationLength: historyMessages.length,
        toolsAvailable: Array.isArray(enabledTools) ? enabledTools.length : 0,
        provider: agent.aiProvider || 'default',
        model: agent.aiModel || 'default',
        responseLength: responseText.length,
        timestamp: new Date().toISOString()
      },
      summary: `Consulted agent "${agent.title}" and received ${responseText.length} character response`,
      nextSteps: [
        'Review the agent\'s response for insights',
        'Continue the conversation if needed using the agent\'s page',
        'Consider adjusting the agent\'s configuration if the response wasn\'t helpful',
        `Agent: ${agent.title} (${agent.id})`
      ]
    }, { headers: spendFallbackHeaders(spendFallback) });

  } catch (error) {
    loggers.api.error('Error during agent consultation:', error as Error);
    return NextResponse.json(
      { error: `Failed to consult agent: ${error instanceof Error ? error.message : String(error)}` },
      { status: 500 }
    );
  } finally {
    // Generation never reached trackUsage (pre-generation error/exit) — free the hold.
    if (holdId && !holdHandedOff) void releaseHold(holdId).catch(() => {});
  }
}
