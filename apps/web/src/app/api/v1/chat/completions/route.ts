import { toPersonalSubscriptionTier } from '@pagespace/lib/billing/subscription-tiers';
import { NextResponse } from 'next/server';
import { streamText, convertToModelMessages, stepCountIs, tool, jsonSchema } from 'ai';
import type { ToolSet, ModelMessage } from 'ai';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { users } from '@pagespace/db/schema/auth';
import { PageType } from '@pagespace/lib/utils/enums';
import { loggers } from '@pagespace/lib/logging/logger-config';
import {
  authenticateRequestWithOptions,
  isAuthError,
  isMCPAuthResult,
  getAllowedDriveIds,
  isScopedMCPAuth,
  canPrincipalViewPage,
  canPrincipalEditPage,
  isPrincipalDriveMember,
} from '@/lib/auth';
import { checkChatPageScope } from '@/lib/auth/chat-page-scope';
import { createAIProvider, isProviderError } from '@/lib/ai/core/provider-factory';
import { toolModelContext } from '@/lib/ai/core/tool-model-context';
import { chatForModel } from '@/lib/ai/core/drive-model-reach';
import { buildSystemPrompt } from '@/lib/ai/core/system-prompt';
import { sanitizeMessagesForModel, extractMessageContent, convertDbMessageToUIMessage, extractToolResults, screenFilePartsAgainstBlocklist } from '@/lib/ai/core/message-utils';
import { messageRepository } from '@/lib/repositories/message-repository';
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import { filterToolsForReadOnly, filterToolsForMcpScope, filterToolsForImageGen, filterToolsForSandboxEnablement, filterToolsForSandboxTier, filterToolsForLoginAccounts } from '@/lib/ai/core/tool-filtering';
import { hasUsableLoginAccount } from '@/lib/agent-accounts/login-account-availability';
import { resolveSandboxToolEligibilityForConversation } from '@/lib/ai/core/sandbox-tool-eligibility';
import { getModelCapabilities, hasVisionCapability, getToolMediaCapabilities } from '@/lib/ai/core/model-capabilities';
import { hasFileParts, validateUserMessageFileParts } from '@/lib/ai/core/validate-image-parts';
import { mayUseStoredImages, UNKNOWN_ATTACHMENT_ERROR } from '@/lib/upload/chat-attachment-access';
import { contentBlockedResponse, contentBlockedResponseFor } from '@/lib/upload/content-blocked-response';
import { applyToolExposureMode } from '@/lib/ai/tools/tool-exposure';
import { repairDeferredToolCall } from '@/lib/ai/tools/execute-tool-envelope';
import { finishTool, FINISH_TOOL_NAME } from '@/lib/ai/tools/finish-tool';
import { finishWithReply, forceReplyStep } from '@/lib/ai/core/final-reply';
import { visualToolResultScreenParts } from '@/lib/ai/tools/read-page-vision-output';
import { describeApprovedReads } from '@/lib/ai/core/sandbox-file-output';
import { guardToolResultMedia } from '@/lib/ai/tools/tool-media-guard';
import { validateInferenceRequest } from '@/lib/ai/openai-api/validate-inference-request';
import { adaptToOpenAIChunk } from '@/lib/ai/openai-api/adapt-to-openai-chunk';
import { buildToolSummaryEvent } from '@/lib/ai/openai-api/build-tool-summary-event';
import { validateConversationAccess } from '@/lib/ai/openai-api/v1-conversations';
import { authorizePageConversation, type PageConversationFacts } from '@/lib/ai/core/authorize-page-conversation';
import { extractToolCallsFromSteps } from '@/lib/ai/openai-api/extract-tool-calls-from-steps';
import { resolveHoldDisposition } from '@/lib/ai/openai-api/resolve-hold-disposition';
import { describeErrorCause } from '@/lib/ai/openai-api/describe-error-cause';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { AIMonitoring, extractOpenRouterCostDollars, extractOpenRouterGenerationIds } from '@pagespace/lib/monitoring/ai-monitoring';
import { canConsumeAI, resolveEntitlementTier } from '@pagespace/lib/billing/credit-gate';
import { agentCallSpend, resolvedSpend, spendDriveId } from '@pagespace/lib/billing/spend-target';
import { spendFallbackHeaders, spendFallbackNotice, type SpendFallbackNotice } from '@pagespace/lib/billing/spend-fallback';
import { isMeteringExempt } from '@pagespace/lib/ai/model-defaults';
import { resolveGenerationAdmission } from '@/lib/ai/core/generation-admission';
import { createAdminRestrictedResponse, createSubscriptionRequiredResponse, requiresProSubscription } from '@/lib/subscription/rate-limit-middleware';
import { MAX_CHAT_INFLIGHT } from '@pagespace/lib/billing/credit-pricing';
import { estimateChatHoldCentsForModel } from '@pagespace/lib/monitoring/chat-pricing';
import { releaseHold } from '@pagespace/lib/billing/credit-consume';
import { creditGateErrorResponse } from '@/lib/subscription/credit-gate-response';
import { readSummaryBeforeHistory, prepareHistoryForModel, finishModelRequest } from '@/lib/ai/core/context-assembly';
import { capStepToolPayloads } from '@/lib/ai/core/cap-step-tool-payloads';
import { appendTurnContextToLastUserMessage } from '@/lib/ai/core/prompt-assembly';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { lostSkillsNotice } from '@/lib/ai/tools/skill-tools';
import { agentRunSkillAccess } from '@/lib/commands/agent-skill-settings-loader';
import { createThinkingGuard } from '@/lib/ai/core/thinking-guard';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

export const maxDuration = 300;

const AUTH_OPTIONS = { allow: ['mcp'] as const, requireCSRF: false };

// Runtime-toggled tools that must stay directly callable even in search mode.
const ALWAYS_UPFRONT_TOOLS = new Set(['web_search']);

/**
 * Whether the caller's own conversation is one of this agent page's.
 *
 * A `type='client'` thread (the shape `POST /api/v1/conversations` mints) is created before anyone
 * knows which agent it will talk to: the model, and therefore the agent page, arrives with the first
 * completion. That one claims it here, whoever keeps the history. The stamp is what makes the thread's
 * rows page-scoped, and so what the history load and every rule about a page's chats go by. It is
 * write-once in the statement: a thread another request claimed after it was read stays with the page
 * it went to, and only that page may go on.
 */
async function belongsToAgentPage(
  conversation: PageConversationFacts & { id: string },
  userId: string,
  pageId: string,
): Promise<boolean> {
  if (conversation.type === 'client' && conversation.agentPageId === null) {
    if ((await conversationRepository.stampClientConversationPage(conversation.id, pageId)) === 'stamped') return true;
    const claimed = await conversationRepository.getConversation(conversation.id);
    return claimed?.agentPageId === pageId;
  }
  return authorizePageConversation(conversation, { userId, pageId }).allowed;
}

const conversationNotFound = () => NextResponse.json({ error: 'Conversation not found' }, { status: 404 });

export async function POST(request: Request): Promise<Response> {
  // 1. Authenticate — MCP tokens only; no session, no CSRF, no browser session ID
  const authResult = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(authResult)) {
    auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'openai_inference', resourceId: 'post', details: { reason: 'auth_failed', method: 'POST', authFailureReason: authResult.authFailureReason }, riskScore: 0.5 });
    return authResult.error;
  }

  // 2. Validate request body
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const validation = validateInferenceRequest(rawBody);
  if (!validation.ok) {
    return NextResponse.json({ error: validation.error }, { status: validation.status });
  }

  const { pageId, model: modelName, messages, driveContext, conversationId: incomingConversationId, clientTools: rawClientTools, disableServerTools, clientManagesHistory } = validation.data;

  // Build the caller's client-side tool set. Tools registered without `execute` are returned
  // to the caller as native tool_calls — the SDK pauses, the caller executes locally, and the
  // conversation resumes via role:tool messages (see multi-turn conversation API, PR #1552).
  const clientToolSet: ToolSet = {};
  for (const def of rawClientTools ?? []) {
    clientToolSet[def.function.name] = tool({
      description: def.function.description ?? '',
      inputSchema: jsonSchema(def.function.parameters ?? { type: 'object', properties: {} }),
      // No execute — signals to the SDK to return this call to the caller.
    }) as ToolSet[string];
  }
  const hasClientTools = Object.keys(clientToolSet).length > 0;
  const useServerTools = !disableServerTools;

  // 3. MCP drive-scope check
  const scopeError = await checkChatPageScope(authResult, pageId);
  if (scopeError) {
    auditRequest(request, { eventType: 'authz.access.denied', userId: authResult.userId, resourceType: 'openai_inference', resourceId: pageId, details: { reason: 'mcp_page_scope_denied', method: 'POST' }, riskScore: 0.5 });
    return scopeError;
  }

  // 4. Load agent page
  const [page] = await db.select().from(pages).where(eq(pages.id, pageId));
  if (!page || page.type !== PageType.AI_CHAT) {
    return NextResponse.json({ error: 'Agent not found' }, { status: 404 });
  }

  // 5. Permission check. View is necessary but not sufficient: this endpoint runs
  // the agent's server-side tools (including write tools) with the agent page as the
  // actor, so it requires the same edit gate the in-app page chat enforces before
  // sending a message. A view-only caller must not be able to drive writes.
  const canView = await canPrincipalViewPage(authResult, pageId);
  if (!canView) {
    auditRequest(request, { eventType: 'authz.access.denied', userId: authResult.userId, resourceType: 'openai_inference', resourceId: pageId, details: { reason: 'no_view_permission', method: 'POST' }, riskScore: 0.5 });
    return deniedResponse(actorFromAuth(authResult), pageId, NextResponse.json({ error: 'Access denied' }, { status: 403 }));
  }
  const canEdit = await canPrincipalEditPage(authResult, pageId);
  if (!canEdit) {
    auditRequest(request, { eventType: 'authz.access.denied', userId: authResult.userId, resourceType: 'openai_inference', resourceId: pageId, details: { reason: 'no_edit_permission', method: 'POST' }, riskScore: 0.5 });
    return deniedResponse(actorFromAuth(authResult), pageId, NextResponse.json({ error: 'Access denied' }, { status: 403 }));
  }

  // 5b. Image security gate — mirrors the in-app chat route
  // (apps/web/src/app/api/ai/chat/route.ts). Runs after the permission checks so an
  // unauthorized caller gets the 403 and never learns anything page-specific from image
  // errors, and before the credit hold (6b) so a rejected image never reserves a hold or
  // an in-flight slot. EVERY message in the request body is validated — not just the
  // newest one (non-threaded and client_manages_history callers resend full history) and
  // not just user-role ones: normalizeMessage passes pre-built `parts` arrays through
  // as-is and the AI SDK forwards assistant file parts to the provider exactly like user
  // ones, so an assistant-role message must not bypass the data:-URL/size/magic-byte rules.
  const messagesWithFileParts = messages.filter(m => hasFileParts(m));
  for (const messageWithFileParts of messagesWithFileParts) {
    const imageValidation = validateUserMessageFileParts(messageWithFileParts);
    if (!imageValidation.valid) {
      return NextResponse.json({ error: imageValidation.error }, { status: 400 });
    }
  }
  const requestHasImageParts = messagesWithFileParts.length > 0;

  // 5b'. Content blocklist — every image the request body carries, in ONE
  // lookup. Persistence screens only the newest message, and only on a threaded
  // call: a stateless call persists nothing and a client_manages_history call
  // resends earlier turns the server never saw. Refused the same way persistence
  // refuses it, before the credit hold. Covers `file` parts (`data:` bytes and
  // echoed chat-attachment keys, as screenFilePartsAgainstBlocklist defines
  // them) and the image bytes of client-supplied `read_page` visual results,
  // which pass through normalization as pre-built parts and reach a vision
  // model as image data. Screened rather than dropped: client_manages_history
  // callers legitimately resend read_page results the server delivered earlier.
  const visualResults = visualToolResultScreenParts(messages);
  // Bytes that can't be decoded can't be checked: refused like a block.
  if (visualResults.undecodable) return contentBlockedResponse();
  const screenableParts = [...messagesWithFileParts.flatMap(m => m.parts), ...visualResults.parts];
  if (screenableParts.length > 0) {
    const { blockedHashes } = await screenFilePartsAgainstBlocklist(screenableParts, { userId: authResult.userId });
    if (blockedHashes.length > 0) return contentBlockedResponse();
  }

  // 5c. Conversation ownership check — if a conversation_id is provided the caller
  // must own the conversations row. This prevents one user from appending messages
  // into another user's thread. In both modes it must also be a conversation of THIS
  // agent page: the scope and permission checks above answered for `pageId` alone, so
  // a conversation of another page (or an account-wide one, which has no page) is
  // refused before anything is saved, and a client thread no agent has yet is claimed for it.
  //
  // client_manages_history callers (e.g. pi) manage their own context window and may
  // supply a brand-new conversation_id. When the row doesn't exist yet we auto-create it
  // here (not deferred) so we can immediately re-read and catch a TOCTOU race where two
  // requests collide on the same new ID. We still 403 on wrong owner and 404 on inactive.
  // Fail-closed: private by default. Only shared conversations get mention notifications.
  let isConversationShared = false;
  // SPEND-7: an API client thread (`type='client'`) is a session opened in its drive.
  let clientThreadDriveId: string | null = null;
  // A client thread's drive is a claim made when the thread was minted; it is re-checked on use
  // exactly as drive_context is (D-OW-64), so membership lost since then names nothing.
  const threadDriveRefusal = async (threadDriveId: string | null): Promise<Response | null> => {
    if (threadDriveId === null || (await isPrincipalDriveMember(authResult, threadDriveId))) return null;
    auditRequest(request, { eventType: 'authz.access.denied', userId: authResult.userId, resourceType: 'drive', resourceId: threadDriveId, details: { reason: 'thread_drive_denied', method: 'POST' }, riskScore: 0.5 });
    return NextResponse.json({ error: 'conversation_id belongs to a drive you cannot use' }, { status: 403 });
  };
  if (incomingConversationId) {
    const conv = await conversationRepository.getConversation(incomingConversationId);
    if (conv?.type === 'client' && conv.agentPageId === null && conv.isActive && conv.userId === authResult.userId) {
      // Before the claim, in both modes: a refused call must not leave the thread claimed.
      const refused = await threadDriveRefusal(conv.contextId);
      if (refused) return refused;
    }
    if (clientManagesHistory) {
      if (conv) {
        // Row exists — apply the same isActive + ownership checks as the normal path.
        if (!conv.isActive || conv.userId !== authResult.userId) return conversationNotFound();
        if (!(await belongsToAgentPage(conv, authResult.userId, pageId))) return conversationNotFound();
        isConversationShared = conv.isShared === true;
      } else {
        // First use: create the row then re-read to verify ownership, guarding against
        // the unlikely TOCTOU case where two requests race on the same new UUID.
        await conversationRepository.createConversation(incomingConversationId, authResult.userId, pageId);
        const owned = await conversationRepository.getConversation(incomingConversationId);
        if (!owned || !owned.isActive || owned.userId !== authResult.userId || !(await belongsToAgentPage(owned, authResult.userId, pageId))) {
          return conversationNotFound();
        }
        // newly created rows are always isShared: false — isConversationShared stays false
      }
    } else {
      const convAccess = validateConversationAccess(conv, authResult.userId);
      if (!convAccess.ok) {
        return NextResponse.json({ error: convAccess.message }, { status: convAccess.status });
      }
      if (conv && !(await belongsToAgentPage(conv, authResult.userId, pageId))) return conversationNotFound();
      isConversationShared = conv?.isShared === true;
      if (conv?.type === 'client') clientThreadDriveId = conv.contextId;
    }
  }

  // 5c'. An image named rather than sent has to be one this conversation already holds, in
  // whichever message of the request it appears. Before anything is saved or reaches the model.
  if (!(await mayUseStoredImages(messagesWithFileParts, incomingConversationId ?? null))) {
    return NextResponse.json({ error: UNKNOWN_ATTACHMENT_ERROR }, { status: 400 });
  }

  // 5d. SPEND-7: the call spends in the drive of the session it runs in — a client thread's own
  // drive, else the drive the caller names as its session (`drive_context`, once its membership
  // is checked: a drive it cannot use is refused, never swapped for the agent's), else its own
  // conversation on the agent page, whose session is the agent's drive. A thread carries its
  // stored source (SPEND-3) only in its own drive; the gate reads it only when the caller owns
  // that conversation. A stateless call has none.
  if (driveContext !== undefined && !(await isPrincipalDriveMember(authResult, driveContext))) {
    auditRequest(request, { eventType: 'authz.access.denied', userId: authResult.userId, resourceType: 'drive', resourceId: driveContext, details: { reason: 'session_drive_denied', method: 'POST' }, riskScore: 0.5 });
    return NextResponse.json({ error: 'drive_context names a drive you cannot use' }, { status: 403 });
  }
  const threadRefused = await threadDriveRefusal(clientThreadDriveId);
  if (threadRefused) return threadRefused;
  let spend = agentCallSpend({
    agentDriveId: page.driveId,
    conversationId: incomingConversationId ?? null,
    clientThreadDriveId,
    namedSessionDriveId: driveContext ?? null,
  });
  // The drive the call runs in: its spend, usage attribution and org model policy (POL-8).
  const sessionDriveId = spendDriveId(spend) ?? page.driveId;

  // 6. Create AI provider from agent page config
  const providerResult = await createAIProvider(authResult.userId, {
    selectedProvider: page.aiProvider ?? undefined,
    selectedModel: page.aiModel ?? undefined,
  }, {
    driveId: sessionDriveId,
    contentDriveIds: [page.driveId],
    modelCall: { sessionId: authResult.tokenType === 'session' ? authResult.sessionId : null, conversationId: incomingConversationId ?? null },
  });
  if (isProviderError(providerResult)) {
    return NextResponse.json({ error: providerResult.error, ...(providerResult.code ? { code: providerResult.code, policy: providerResult.policy } : {}) }, { status: providerResult.status });
  }

  // The resolved provider that will ACTUALLY run (post catalog-substitution): an
  // agent configured with `glm` + an invalid model resolves to the metered default,
  // so both the admin gate and the credit gate below key off this, not the raw config.
  const effectiveProvider = providerResult.provider;
  // BYOK (ADR 0009): the factory decided whose key runs (on the resolved provider and the same drives); the
  // gate and billing act on that one decision. On the person's own OpenRouter key: no hold, no charge.
  const ownKey = providerResult.keySource === 'user_key';

  // 6a. Vision-capability gate — judged against the RESOLVED model (post
  // catalog-substitution), not the raw page config: a null or invalid configured model
  // resolves to a real default, and that resolved model is what the images will actually
  // reach. Still before the credit hold (6b) so a rejected image never reserves a hold
  // or an in-flight slot.
  if (requestHasImageParts && !hasVisionCapability(providerResult.modelName)) {
    return NextResponse.json(
      { error: `The selected model "${providerResult.modelName}" does not support image attachments. Please choose a vision-capable model.` },
      { status: 400 },
    );
  }

  // 6b. Prepaid credit gate: block out-of-credits users before any model invocation.
  // Safe in billing-disabled deployments (returns unlimited) and lazy-inits balances.
  const [gateUser] = await db
    .select({ subscriptionTier: users.subscriptionTier, role: users.role })
    .from(users)
    .where(eq(users.id, authResult.userId));

  const consumerTier = toPersonalSubscriptionTier(gateUser?.subscriptionTier);

  // The SHARED entitlement decision a chat turn applies (generation-admission.ts): an
  // admin-only provider (the unmetered Z.ai Coder Plan) is a role block, so no one able to
  // drive a glm-configured agent consumes the admin subscription; a paid-tier model is a tier
  // block — for the tier of whoever funds this call (WAL-8, POL-8), as the spend resolution names it.
  const admission = resolveGenerationAdmission({
    provider: effectiveProvider,
    model: providerResult.modelName,
    subscriptionTier: await resolveEntitlementTier(authResult.userId, consumerTier, spend),
    isAdmin: gateUser?.role === 'admin',
    requiresProSubscription,
    ownKey,
  });
  if (!admission.allowed) {
    auditRequest(request, { eventType: 'authz.access.denied', userId: authResult.userId, resourceType: 'openai_inference', resourceId: pageId, details: { reason: admission.reason, provider: effectiveProvider, method: 'POST' }, riskScore: 0.5 });
    return admission.reason === 'provider_admin_only' ? createAdminRestrictedResponse() : createSubscriptionRequiredResponse();
  }

  // The gate's reservation for this call, released when usage is billed in onFinish.
  // Metering-exempt providers (admin Z.ai Coder Plan) bill on a flat-rate external
  // subscription, so skip the gate entirely — no hold, no balance check — and never
  // debit at settle (see isMeteringExempt in trackAIUsage).
  let holdId: string | undefined;
  // The wallet the hold was placed on, threaded to settlement with it (WAL-5).
  let walletId: string | undefined;
  // SPEND-4: a drive rule that moved the call to another source is reported on the response
  // (the X-Spend-Fallback-* headers), never applied silently.
  let spendFallback: SpendFallbackNotice | null = null;
  if (!isMeteringExempt(effectiveProvider) && !ownKey) {
    const creditGate = await canConsumeAI(authResult.userId, consumerTier, {
      spend,
      estCostCents: estimateChatHoldCentsForModel(page.aiModel ?? undefined),
      maxInFlight: MAX_CHAT_INFLIGHT,
    });
    if (!creditGate.allowed) {
      auditRequest(request, { eventType: 'data.write', userId: authResult.userId, resourceType: 'openai_inference', resourceId: pageId, details: { reason: creditGate.reason }, riskScore: 0 });
      return creditGateErrorResponse(creditGate.reason, creditGate.refusal);
    }
    holdId = creditGate.holdId;
    walletId = creditGate.walletId;
    spend = resolvedSpend(spend, creditGate.spendSource, creditGate.fallbackFromWalletId);
    spendFallback = spendFallbackNotice(creditGate);
    // WAL-8 (D-OW-64): the plan is judged again on the tier of the source the gate actually HELD;
    // the pre-read can judge a source the gate then moved off. A refusal frees the hold at once.
    if (creditGate.entitlementTier !== undefined) {
      const held = resolveGenerationAdmission({
        provider: effectiveProvider,
        model: providerResult.modelName,
        subscriptionTier: creditGate.entitlementTier,
        isAdmin: gateUser?.role === 'admin',
        requiresProSubscription,
      });
      if (!held.allowed) {
        if (holdId) await releaseHold(holdId).catch(() => {});
        auditRequest(request, { eventType: 'authz.access.denied', userId: authResult.userId, resourceType: 'openai_inference', resourceId: pageId, details: { reason: held.reason, provider: effectiveProvider, method: 'POST', stage: 'held_source' }, riskScore: 0.5 });
        return held.reason === 'provider_admin_only' ? createAdminRestrictedResponse() : createSubscriptionRequiredResponse();
      }
    }
  }

  // Ownership of the hold transfers to the streaming lifecycle only once we return the
  // streaming Response (set just before `return new Response`). Until then, ANY throw in the
  // setup below — capabilities lookup, convertToModelMessages, message persistence — must
  // free the hold, or a pre-stream failure strands the user's credits plus an in-flight slot
  // until CREDIT_HOLD_TTL_SECONDS expires (L6). The finally enforces that.
  let holdHandedOff = false;
  try {
    // 7. Build system prompt from agent page config
    const systemPrompt = page.systemPrompt
      ?? buildSystemPrompt(false);

    // 7b. Build the final tool set and stop conditions based on the request mode:
    //   server-only (useServerTools && !hasClientTools)  — full PageSpace tools + finish tool (default)
    //   client-only (!useServerTools) — caller tools only, or empty if no client tools provided
    //   both        (useServerTools && hasClientTools) — merged; client wins on name collision
    // Client modes skip the finish tool because the caller controls the conversation externally;
    // each round-trip is a new request and the finish tool would conflict with that flow.
    // disable_server_tools is honoured independently of whether client tools are present:
    //   disable_server_tools:true with no tools → no tools at all (model generates text only).
    const agentEnabledTools = page.enabledTools as string[] | null;
    const toolExposureMode = (page.toolExposureMode as 'upfront' | 'search' | null) ?? 'upfront';

    const inServerOnlyMode = useServerTools && !hasClientTools;

    let finalTools: ToolSet;
    // PageSpace's tools in this run, those behind execute_tool included: what the agent's skills are judged by. A tool
    // the caller supplies is not one of them.
    let agentToolNames: string[] = [];
    let toolDiscoveryPrompt = '';
    const stopConditions = inServerOnlyMode
      ? [finishWithReply(FINISH_TOOL_NAME), stepCountIs(100)]
      : [stepCountIs(100)];

    // Hide account-level-only tools (e.g. create_drive) from a drive-scoped MCP token's tool list.
    const isMcpScopedRequest = isScopedMCPAuth(authResult);

    if (inServerOnlyMode) {
      // server-only: existing pipeline unchanged
      // Image generation is in an ADMIN-ONLY rollout and is exposed solely through the
      // chat route's explicit toggle — never through the OpenAI-compatible API.
      const baseTools = filterToolsForImageGen(
        filterToolsForMcpScope(filterToolsForReadOnly(pageSpaceTools, false), isMcpScopedRequest),
        false,
      );
      let filteredTools: ToolSet =
        agentEnabledTools != null
          ? (Object.fromEntries(
              Object.entries(baseTools).filter(([name]) => agentEnabledTools.includes(name)),
            ) as ToolSet)
          : (baseTools as ToolSet);
      // The per-agent sandbox switch AND payer-tier eligibility — same gate
      // the chat route applies. Short-circuited on sandboxEnabled first —
      // most agents never touch the sandbox, so this skips the payer-tier
      // DB round trip for the common case.
      const sandboxEnabled = Boolean(page.sandboxEnabled);
      // Bound-session first (review #2326) — same payer source as the chat
      // route. An unbound (or auto-generated) page conversation is not
      // eligible (codex round 14): acquire answers no_session for it.
      const sandboxTierEligible = sandboxEnabled
        ? await resolveSandboxToolEligibilityForConversation(incomingConversationId, 'page', actorFromAuth(authResult))
        : false;
      filteredTools = filterToolsForSandboxEnablement(filteredTools, sandboxEnabled) as ToolSet;
      // Tier strips only COMPUTE tools; the chat-only session family stays
      // available to free payers (sessions/chat are free on every plan).
      filteredTools = filterToolsForSandboxTier(filteredTools, sandboxTierEligible) as ToolSet;
      // browser_login only for an agent with a website login this caller can use (slice 4).
      if ('browser_login' in filteredTools) {
        filteredTools = filterToolsForLoginAccounts(filteredTools, await hasUsableLoginAccount({ actor: actorFromAuth(authResult), owner: { kind: 'agent_page', agentPageId: page.id }, allowedDriveIds: getAllowedDriveIds(authResult) })) as ToolSet;
      }
      // spawn_session/send_session used to be stripped here: this route
      // authenticates via MCP/API credentials, never a browser session cookie,
      // and dispatch worked by forwarding that cookie — so the pair could only
      // ever refuse (codex round 8). Dispatch signs its own hop now, so an SDK,
      // CLI or Claude-Code caller on an API key can drive a worker like any
      // other client, and the token's drive ceiling rides the signed payload.
      agentToolNames = Object.keys(filteredTools);
      const exposure = applyToolExposureMode(filteredTools, toolExposureMode, ALWAYS_UPFRONT_TOOLS);
      filteredTools = exposure.tools;
      toolDiscoveryPrompt = exposure.toolDiscoveryPrompt;
      finalTools = { ...filteredTools, ...finishTool } as ToolSet;
    } else if (!useServerTools) {
      // client-only or no-tools: just client tools (may be empty when disable_server_tools=true but no tools provided)
      finalTools = clientToolSet;
    } else {
      // both: server tools + client tools; client wins on name collision
      // Image generation is in an ADMIN-ONLY rollout and is exposed solely through the
      // chat route's explicit toggle — never through the OpenAI-compatible API.
      const baseTools = filterToolsForImageGen(
        filterToolsForMcpScope(filterToolsForReadOnly(pageSpaceTools, false), isMcpScopedRequest),
        false,
      );
      let filteredTools: ToolSet =
        agentEnabledTools != null
          ? (Object.fromEntries(
              Object.entries(baseTools).filter(([name]) => agentEnabledTools.includes(name)),
            ) as ToolSet)
          : (baseTools as ToolSet);
      // The per-agent sandbox switch AND payer-tier eligibility — same gate
      // the chat route applies. Short-circuited on sandboxEnabled first —
      // most agents never touch the sandbox, so this skips the payer-tier
      // DB round trip for the common case.
      const sandboxEnabled = Boolean(page.sandboxEnabled);
      // Bound-session first (review #2326) — same payer source as the chat
      // route. An unbound (or auto-generated) page conversation is not
      // eligible (codex round 14): acquire answers no_session for it.
      const sandboxTierEligible = sandboxEnabled
        ? await resolveSandboxToolEligibilityForConversation(incomingConversationId, 'page', actorFromAuth(authResult))
        : false;
      filteredTools = filterToolsForSandboxEnablement(filteredTools, sandboxEnabled) as ToolSet;
      // Tier strips only COMPUTE tools; the chat-only session family stays
      // available to free payers (sessions/chat are free on every plan).
      filteredTools = filterToolsForSandboxTier(filteredTools, sandboxTierEligible) as ToolSet;
      // browser_login only for an agent with a website login this caller can use (slice 4).
      if ('browser_login' in filteredTools) {
        filteredTools = filterToolsForLoginAccounts(filteredTools, await hasUsableLoginAccount({ actor: actorFromAuth(authResult), owner: { kind: 'agent_page', agentPageId: page.id }, allowedDriveIds: getAllowedDriveIds(authResult) })) as ToolSet;
      }
      // spawn_session/send_session used to be stripped here: this route
      // authenticates via MCP/API credentials, never a browser session cookie,
      // and dispatch worked by forwarding that cookie — so the pair could only
      // ever refuse (codex round 8). Dispatch signs its own hop now, so an SDK,
      // CLI or Claude-Code caller on an API key can drive a worker like any
      // other client, and the token's drive ceiling rides the signed payload.
      const serverToolNames = Object.keys(filteredTools);
      const exposure = applyToolExposureMode(filteredTools, toolExposureMode, ALWAYS_UPFRONT_TOOLS);
      // A caller's tool takes the place of ours only where the model calls ours by name, not behind execute_tool.
      agentToolNames = serverToolNames.filter((name) => !(name in clientToolSet && name in exposure.tools));
      filteredTools = exposure.tools;
      toolDiscoveryPrompt = exposure.toolDiscoveryPrompt;
      finalTools = { ...filteredTools, ...clientToolSet } as ToolSet;
    }

    // Guard against stale tool-result media (read_page images/PDFs, browser
    // screenshots from an earlier turn/request) being re-embedded when history is
    // re-converted for a model or provider that cannot take them.
    finalTools = guardToolResultMedia(finalTools, getToolMediaCapabilities(providerResult.modelName, providerResult.provider));

    // Load the caller's timezone so time-aware tools (calendar, task triggers)
    // resolve dates in the user's zone instead of defaulting to UTC, matching
    // the in-app page chat (apps/web/src/app/api/ai/chat/route.ts:833).
    const [user] = await db
      .select({ timezone: users.timezone })
      .from(users)
      .where(eq(users.id, authResult.userId));
    const userTimezone = user?.timezone ?? undefined;

    // 8. Build message context and save new user message
    const isThreadMode = incomingConversationId !== undefined;
    const conversationId = isThreadMode ? incomingConversationId : createId();

    // `conversation_id` IS the persistence switch, and its absence means the
    // caller opted out. The public contract is explicit — "Each call is
    // stateless by default: you send the messages, the agent replies, nothing
    // is kept. Pass a conversation_id and the thread becomes durable"
    // (apps/marketing/src/app/docs/features/agent-api/page.tsx) — so a default
    // call must persist NOTHING, and this route was trying to save both sides
    // of it anyway. `messages.conversationId` is NOT NULL with an FK to
    // `conversations.id`, and the minted id has no row, so every one of those
    // saves died 23503 in setup and 500'd the request before streaming (#2414).
    //
    // Creating the row instead would have "fixed" the 500 by making the
    // stateless path durable: prompts a caller deliberately left unthreaded
    // would land in the agent's history, visible in the app. That is the wrong
    // half of the contract to change. Skipping the writes honours it and
    // removes the FK violation at the same time.
    //
    // The id itself lives on as an in-request correlation key — tool
    // attribution (`aiConversationId`) and the usage row both take it, and
    // neither column carries an FK — so nothing downstream needs a real row.
    const persistConversation = isThreadMode;

    const userMessage = messages[messages.length - 1];

    let inferenceMessages = messages;
    let summaryState: Awaited<ReturnType<typeof readSummaryBeforeHistory>> = null;
    if (isThreadMode && !clientManagesHistory) {
      // Reads the UNIFIED `messages` table (epic "Agent-Session Single Source
      // of Truth", Phase 4 / D6). `pageId` stays a real scope: it is what
      // stops a caller pairing another page's conversationId with a page they
      // can reach. For a `type='client'` thread that scope resolves through
      // `conversations.agentPageId`, stamped in 5c — see `unifiedPageScope`.
      summaryState = await readSummaryBeforeHistory(conversationId, { source: 'page', pageId }, { id: authResult.userId });
      const dbMessages = await messageRepository.getMessagesForPage(actorFromAuth(authResult), pageId, conversationId);
      inferenceMessages = [...await Promise.all(dbMessages.map(convertDbMessageToUIMessage)), userMessage];
    }

    // Back-fill: when the client manages full history, persist tool results that arrived
    // in role:tool messages (normalizeMessages collapsed them into assistant UIMessage parts).
    // We cannot use msg.id — pagespace-cli sends OpenAI-format messages without id fields, so
    // normalizeMessages assigns a random createId(). Instead we match DB assistant rows by
    // tool_call_id, which is a stable key present in both the request body and the DB toolCalls.
    if (clientManagesHistory && isThreadMode) {
      const resultsByCallId = new Map<string, ReturnType<typeof extractToolResults>[number]>();
      for (const msg of messages.slice(0, -1)) {
        if (msg.role !== 'assistant') continue;
        for (const result of extractToolResults(msg)) {
          resultsByCallId.set(result.toolCallId, result);
        }
      }
      if (resultsByCallId.size > 0) {
        // Fire-and-forget — the response does not wait for back-fill to complete.
        // Best-effort: a failure is logged but does not affect the streaming reply.
        messageRepository.getMessagesByConversationId(conversationId)
          .then(dbRows => {
            for (const row of dbRows) {
              if (row.role !== 'assistant' || !row.isActive) continue;
              const rawArr: unknown[] = Array.isArray(row.toolCalls)
                ? row.toolCalls
                : (() => {
                    try { const p = JSON.parse(row.toolCalls as string); return Array.isArray(p) ? p : []; }
                    catch { return []; }
                  })();
              const matched = rawArr
                .filter((tc): tc is Record<string, unknown> =>
                  typeof tc === 'object' && tc !== null &&
                  typeof (tc as Record<string, unknown>).toolCallId === 'string' &&
                  resultsByCallId.has((tc as Record<string, unknown>).toolCallId as string)
                )
                .map(tc => resultsByCallId.get(tc.toolCallId as string)!);
              if (matched.length > 0) {
                messageRepository.updateMessageToolResults(row.id, conversationId, matched)
                  .catch((err: unknown) => loggers.ai.error('OpenAI API: failed to back-fill tool results', err as Error));
              }
            }
          })
          .catch((err: unknown) => loggers.ai.error('OpenAI API: failed to load rows for tool-result back-fill', err as Error));
      }
    }

    const userMessageId = userMessage.id;
    if (persistConversation && userMessage && userMessage.role === 'user') {
      await messageRepository.savePageMessage({
        messageId: userMessageId,
        pageId,
        conversationId,
        userId: authResult.userId,
        role: 'user',
        content: extractMessageContent(userMessage),
        uiMessage: userMessage,
      });
    }

    auditRequest(request, { eventType: 'data.write', userId: authResult.userId, resourceType: 'openai_inference', resourceId: pageId, details: { model: modelName, conversationId }, riskScore: 0 });

    // 9. Run inference — no UI coupling (no WebSocket, no stream lifecycle, no session ID)
    const startTime = Date.now();

    // OpenAI-style callers may supply their own system message(s) in the request.
    // sanitizeMessagesForModel strips system-role messages from the array (system content
    // must ride in the `system:` option, not messages[], per AI SDK prompt-injection
    // hardening), so hoist any caller system instructions into the system prompt first —
    // dropping them silently would break standard OpenAI clients.
    const callerSystemPrompt = inferenceMessages
      .filter(m => m.role === 'system')
      .map(extractMessageContent)
      .filter(Boolean)
      .join('\n\n');
    const sanitized = sanitizeMessagesForModel(inferenceMessages);

    // Sliding-window compaction: only active for thread-mode calls where we own history.
    // Non-admin users, client-manages-history, and non-thread-mode all get exact legacy behavior.
    let compactedModelMessages: ModelMessage[] = await convertToModelMessages(describeApprovedReads(sanitized, {}));
    let lostSkills: readonly string[] = [];
    let v1ScheduleCompaction: () => void = () => undefined;
    if (isThreadMode && !clientManagesHistory) {
      // The stored thread follows the rules of a page chat: an earlier call may have run on another model than this one.
      const chat = await chatForModel(sanitized, page, actorFromAuth(authResult), toolModelContext(providerResult));
      const prepared = await prepareHistoryForModel({
        history: chat.history,
        storedHistory: sanitized,
        conversationId,
        source: 'page',
        pageId,
        summaryState,
        turnModelOnly: true,
        maySeeSummary: chat.maySeeSummary,
        model: providerResult.modelName,
        provider: providerResult.provider,
        systemPrompt: systemPrompt + (callerSystemPrompt ? `\n\n${callerSystemPrompt}` : '') + toolDiscoveryPrompt,
        tools: finalTools as Record<string, unknown>,
        user: { id: authResult.userId, role: gateUser?.role ?? null },
        spend,
        // BYOK: the compaction this call schedules decides as the call did, on the agent page's drive too (ADR 0009).
        keySource: providerResult.keySource,
        contentDriveIds: [page.driveId],
      });
      lostSkills = prepared.lostSkills;
      // A summary written from a history with parts left out would keep them out for every later model, so none is stored.
      if (!chat.withheld && !prepared.summaryWithheld) v1ScheduleCompaction = prepared.scheduleCompaction;
      ({ modelMessages: compactedModelMessages } = await finishModelRequest({ prepared, tools: finalTools }));
    }

    // Standard OpenAI-style cancel: the consumer closing the HTTP connection stops generation.
    // Next.js fires request.signal on disconnect; the ReadableStream's cancel() (below) is a
    // belt-and-suspenders path for disconnects detected at the response-stream layer.
    const abortController = new AbortController();
    if (request.signal.aborted) {
      // The consumer already dropped the connection during the pre-stream setup above.
      // addEventListener won't replay a past abort, so trip the controller now — otherwise
      // streamText would receive a non-aborted signal and burn tokens for a gone client.
      abortController.abort();
    } else {
      request.signal.addEventListener('abort', () => abortController.abort(), { once: true });
    }

    // Settle billing exactly once. streamText.onFinish does NOT fire on abort (onAbort does),
    // so both callbacks funnel through here. Tokens burned before an abort are real provider
    // spend, so we bill them and release the gate's hold in the same path. A mid-stream error
    // passes errored:true so the burned tokens are billed as a failure (success:false) — like
    // ai/chat's error-path trackUsage — instead of being released and lost (L7).
    let settled = false;
    let assistantText = '';
    const settle = async ({ aborted, errored = false, text, totalUsage, steps }: {
      aborted: boolean;
      errored?: boolean;
      text?: string;
      totalUsage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; reasoningTokens?: number };
      steps?: unknown[];
    }) => {
      if (settled) return;
      settled = true;

      const assistantId = createId();
      const extracted = extractToolCallsFromSteps(steps ?? []);
      const hasContent = text !== undefined || extracted.toolCalls.length > 0;
      // Both halves of the exchange follow the one switch: a stateless call
      // keeps the reply no more than it keeps the prompt. The billing that
      // follows is unconditional — an unpersisted turn is still real spend.
      if (persistConversation && hasContent) {
        await messageRepository.savePageMessage({
          messageId: assistantId,
          pageId,
          conversationId,
          userId: null,
          role: 'assistant',
          content: text ?? '',
          toolCalls: extracted.toolCalls.length > 0 ? extracted.toolCalls : undefined,
          toolResults: extracted.toolResults.length > 0 ? extracted.toolResults : undefined,
          ...(page?.driveId && isConversationShared && {
            mentionNotify: {
              driveId: page.driveId,
              triggeredByUserId: authResult.userId,
              mentionerName: page.title ?? undefined,
            },
          }),
        }).catch((err: unknown) => {
          loggers.ai.error('OpenAI API: failed to save assistant message', err as Error, describeErrorCause(err));
        });
      }

      // trackUsage -> consumeCredits decrements the balance and deletes the hold in one
      // transaction (idempotent if the hold is already gone). success:false on abort/error
      // still bills burned tokens while marking the run unsuccessful.
      await AIMonitoring.trackUsage({
        keySource: providerResult.keySource,
        userId: authResult.userId,
        provider: providerResult.provider,
        model: providerResult.modelName,
        source: 'chat',
        inputTokens: totalUsage?.inputTokens,
        outputTokens: totalUsage?.outputTokens,
        cachedInputTokens: totalUsage?.cachedInputTokens,
        reasoningTokens: totalUsage?.reasoningTokens,
        providerCostDollars: extractOpenRouterCostDollars(steps as Parameters<typeof extractOpenRouterCostDollars>[0]),
        openrouterGenerationIds: extractOpenRouterGenerationIds(steps as Parameters<typeof extractOpenRouterGenerationIds>[0]),
        duration: Date.now() - startTime,
        conversationId,
        messageId: assistantId,
        pageId,
        // SPEND-7: attributed to the drive of the session the call ran in.
        driveId: sessionDriveId,
        success: !aborted && !errored,
        holdId,
        walletId,
        metadata: { via: 'openai_api_v1', ...(aborted ? { aborted: true } : {}), ...(errored ? { errored: true } : {}) },
      }).catch((err: unknown) => {
        loggers.ai.error('OpenAI API: failed to track usage', err as Error);
      });
    };

    const toolExecutionContext: ToolExecutionContext = {
      userId: authResult.userId,
      accessActor: actorFromAuth(authResult),
      conversationId,
      timezone: userTimezone,
      // POL-8: the tools are judged by the model this run resolved (an agent with no model runs the default).
      ...toolModelContext(providerResult),
      modelCapabilities: await getModelCapabilities(
        providerResult.modelName,
        providerResult.provider,
      ),
      chatSource: { type: 'page' as const, agentPageId: pageId, agentTitle: page.title },
      creditSpend: { spend, walletId },
      enabledTools: agentEnabledTools ?? null,
      skillAccess: await agentRunSkillAccess(page, { userId: authResult.userId, toolNames: agentToolNames }),
      // Bind tool execution to the MCP token's drive scope and RBAC role so a
      // scoped token cannot reach drives outside its scope — or exceed its own
      // membership role — via the agent's broader ACL.
      mcpAllowedDriveIds: getAllowedDriveIds(authResult),
      mcpTokenId: isMCPAuthResult(authResult) ? authResult.tokenId : undefined,
    };
    // On the last user message, like every per-turn note, so the prefix before it stays cached.
    const sentMessages = appendTurnContextToLastUserMessage(
      compactedModelMessages,
      await lostSkillsNotice(lostSkills, toolExecutionContext, Object.keys(finalTools)),
    );

    const thinkingGuard = createThinkingGuard();
    const aiResult = streamText({
      model: providerResult.model,
      system: systemPrompt + (callerSystemPrompt ? `\n\n${callerSystemPrompt}` : '') + toolDiscoveryPrompt,
      messages: sentMessages,
      tools: finalTools,
      stopWhen: stopConditions,
      // Per-step cap: history is prepared once, but this loop runs many model
      // calls, so one run's oversized tool payloads would otherwise accumulate
      // for its whole duration (#2461 — see cap-step-tool-payloads.ts).
      prepareStep: ({ messages: stepMessages, steps, model: stepModel }) => ({
        messages: thinkingGuard(capStepToolPayloads(stepMessages), stepModel),
        // After a silent finish call, force one text-only reply step (see final-reply.ts).
        ...forceReplyStep(steps, FINISH_TOOL_NAME),
      }),
      // Aborts when the consumer closes the connection (see abortController above).
      abortSignal: abortController.signal,
      experimental_context: toolExecutionContext,
      // Unparseable execute_tool arguments become
      // readable execute_tool results instead of redacted tool errors (see execute-tool-envelope.ts).
      experimental_repairToolCall: repairDeferredToolCall,
      maxRetries: 20,
    });

    // 10. Stream response as OpenAI SSE
    const completionId = `chatcmpl-${createId()}`;
    const created = Math.floor(Date.now() / 1000);
    const encoder = new TextEncoder();

    const stream = new ReadableStream({
      async start(controller) {
        // Per-step tool call state: tracks tool index and presence for finish-step finish_reason
        let stepToolCallIndex = 0;
        let stepHadToolCalls = false;
        // Client-tool tracking: detect when the stream ends on a client-side tool call so we
        // can emit finish_reason:'tool_calls' instead of 'stop' on the final finish chunk.
        const clientToolNames = new Set(Object.keys(clientToolSet));
        let hadClientToolThisStep = false;
        let streamEndedOnClientTool = false;

        try {
          for await (const chunk of aiResult.toUIMessageStream()) {
            if (chunk.type === 'text-delta') assistantText += chunk.delta;

            // Reset per-step state at the start of each inference step
            if (chunk.type === 'start-step') {
              stepToolCallIndex = 0;
              stepHadToolCalls = false;
              hadClientToolThisStep = false;
            }

            // Capture index before increment so the emitted chunk gets the right index
            const toolCallIndex = stepToolCallIndex;
            if (chunk.type === 'tool-input-available') {
              stepHadToolCalls = true;
              stepToolCallIndex++;
              if (clientToolNames.has(chunk.toolName)) {
                hadClientToolThisStep = true;
              }
            }

            if (chunk.type === 'finish-step' && hadClientToolThisStep) {
              streamEndedOnClientTool = true;
            }

            const line = adaptToOpenAIChunk(chunk, {
              id: completionId,
              model: modelName,
              created,
              toolCallIndex,
              hadToolCallsInStep: stepHadToolCalls,
              overrideFinishReason: chunk.type === 'finish' && streamEndedOnClientTool ? 'tool_calls' : undefined,
            });
            if (line) {
              controller.enqueue(encoder.encode(line + '\n\n'));
            }
          }
          // A consumer abort ends the stream gracefully (the SDK emits an abort part) rather
          // than throwing, so settlement happens here for both normal finish and abort. Doing
          // it inside the stream lifecycle — and awaiting it before closing — ensures billing
          // and hold release complete before the response ends, instead of racing a detached
          // callback that a serverless runtime may freeze after the connection drops.
          const aborted = abortController.signal.aborted;
          if (aborted) {
            loggers.ai.info('OpenAI API: stream aborted by consumer', { pageId, conversationId });
          }
          const totalUsage = await Promise.resolve(aiResult.totalUsage).catch(() => undefined);
          const steps = await Promise.resolve(aiResult.steps).catch(() => undefined);
          await settle({ aborted, text: assistantText || undefined, totalUsage, steps });
          if (!aborted) v1ScheduleCompaction();
          if (!aborted) {
            const toolSummary = buildToolSummaryEvent(steps ?? []);
            if (toolSummary) {
              controller.enqueue(encoder.encode(toolSummary + '\n\n'));
            }
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          }
          controller.close();
        } catch (err) {
          const aborted = abortController.signal.aborted;
          // Gather whatever partial usage/spend the stream produced before failing.
          // totalUsage/steps reject if the stream never produced them — treat that as
          // "nothing burned".
          const totalUsage = await Promise.resolve(aiResult.totalUsage).catch(() => undefined);
          const steps = await Promise.resolve(aiResult.steps).catch(() => undefined);

          if (aborted) {
            // Some providers surface an abort as a thrown AbortError instead of ending the
            // stream gracefully. Treat it as a clean stop: settle the partial usage the same
            // way the normal finish path does (resolveHoldDisposition would return 'handed-off'
            // for an aborted streaming phase).
            loggers.ai.info('OpenAI API: stream aborted by consumer', { pageId, conversationId });
            await settle({ aborted: true, text: assistantText || undefined, totalUsage, steps });
            controller.close();
            return;
          }

          // "Billable usage" is strictly real token counts. For a FAILED run, trackUsage only
          // reaches consumeCredits when totalTokens > 0 (ai-monitoring.ts:942) and otherwise
          // just releases the hold. So streamed text or provider cost WITHOUT token counts
          // would settle a misleading $0 row and release anyway — no better than a plain
          // release, but noisier. We therefore only settle-partial when tokens were actually
          // captured; with none, we release the hold directly (Codex P1).
          const hasUsage = !!(totalUsage && (
            (totalUsage.inputTokens ?? 0) > 0 ||
            (totalUsage.outputTokens ?? 0) > 0 ||
            (totalUsage.cachedInputTokens ?? 0) > 0 ||
            (totalUsage.reasoningTokens ?? 0) > 0
          ));
          const disposition = resolveHoldDisposition({ phase: 'streaming', aborted: false, usage: hasUsage });

          loggers.ai.error('OpenAI API: stream failed', err as Error);
          if (disposition === 'settle-partial') {
            // Mid-stream error with real spend: bill the burned tokens best-effort as a failed
            // run (success:false) BEFORE the hold is gone, so reconcile/backfill has the real
            // spend to recover. settle() consumes the hold in the same transaction (L7).
            await settle({ aborted: false, errored: true, text: assistantText || undefined, totalUsage, steps });
          } else if (!settled && holdId) {
            // Nothing was burned: just free the reservation so it doesn't linger to TTL.
            // Idempotent if settlement already happened.
            await releaseHold(holdId).catch(() => {});
          }
          controller.error(err);
        }
      },
      cancel() {
        // Consumer closed the connection mid-stream: stop the model.
        abortController.abort();
      },
    });

    // The streaming lifecycle (settle / the stream's error handler) now owns the hold, so the
    // setup finally below must not release it.
    holdHandedOff = true;
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        ...spendFallbackHeaders(spendFallback),
      },
    });
  } catch (setupError) {
    // An attachment on the content blocklist was refused at persistence, before
    // the model saw it: a neutral 4xx rather than the generic 500 below.
    const blocked = contentBlockedResponseFor(setupError);
    if (blocked) return blocked;
    // Pre-stream failure (capabilities / convertToModelMessages / persistence). No provider
    // tokens were billed; the finally frees the hold. Return 500 like the in-app chat route.
    // ...with the driver's own diagnostics, not just Drizzle's `Failed query:`
    // wrapper — a constraint violation should name its constraint in the log
    // rather than requiring the schema to be read by hand (#2414).
    loggers.ai.error('OpenAI API: request setup failed before streaming', setupError as Error, {
      pageId,
      ...describeErrorCause(setupError),
    });
    return NextResponse.json({ error: 'Failed to process chat request. Please try again.' }, { status: 500 });
  } finally {
    // Setup-phase disposition is always 'release' (resolveHoldDisposition); only act when the
    // stream never took ownership of the hold. AWAIT the release here: this path returns a
    // plain JSON 500 with no stream to keep the runtime alive, so a fire-and-forget release
    // could be abandoned if a serverless runtime freezes after the response — the exact leak
    // this change closes (Codex P2). Idempotent and best-effort.
    if (holdId && !holdHandedOff && resolveHoldDisposition({ phase: 'setup', aborted: false, usage: false }) === 'release') {
      await releaseHold(holdId).catch(() => {});
    }
  }
}
