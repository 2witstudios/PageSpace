import { toPersonalSubscriptionTier, type SubscriptionTier } from '@pagespace/lib/billing/subscription-tiers';
import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { conversations } from '@pagespace/db/schema/conversations';
import { users } from '@pagespace/db/schema/auth';
import { checkActorResourceAuthentication } from '@pagespace/lib/permissions/actor-authentication';
import { canAccessConversation } from '@pagespace/lib/permissions/conversation-access';
import { canConsumeAI, resolveEntitlementTier } from '@pagespace/lib/billing/credit-gate';
import { conversationSpend } from '@pagespace/lib/billing/spend-target';
import { conversationPageId } from '@pagespace/lib/billing/conversation-session';
import { spendFallbackHeaders, spendFallbackNotice, type SpendFallbackNotice } from '@pagespace/lib/billing/spend-fallback';
import { getAgentContextDrives } from '@pagespace/lib/services/drive-agent-service';
import { releaseHold } from '@pagespace/lib/billing/credit-consume';
import { MAX_CHAT_INFLIGHT } from '@pagespace/lib/billing/credit-pricing';
import { isMeteringExempt } from '@pagespace/lib/ai/model-defaults';
import { estimateChatHoldCentsForModel } from '@pagespace/lib/monitoring/chat-pricing';
import { AIMonitoring, estimateTokens, extractOpenRouterCostDollars, extractOpenRouterGenerationIds } from '@pagespace/lib/monitoring/ai-monitoring';
import { messageRepository } from '@/lib/repositories/message-repository';
import { canViewAssistantPlanPage, getActivePlan } from '@/lib/ai/core/plan-binding';
import { toolModelContext } from '@/lib/ai/core/tool-model-context';
import { canUserViewPage } from '@pagespace/lib/permissions/permissions';
import { createAIProvider } from '@/lib/ai/core/provider-factory';
import { resolveAssistantLocation } from '@/lib/ai/core/assistant-location';
import { resolveModelKeySource } from '@/lib/ai/core/model-key-source';
import { createByokUnavailableResponse } from '@/lib/ai/core/byok-responses';
import { resolveProviderModel } from '@/lib/ai/core/ai-providers-config';
import { resolveGenerationAdmission } from '@/lib/ai/core/generation-admission';
import { conversationSessionDriveId } from '@/lib/ai/core/session-spend';
import { priceInterruptedStep } from '@/lib/ai/core/interrupted-step-cost';
import { createAdminRestrictedResponse, createSubscriptionRequiredResponse, requiresProSubscription } from '@/lib/subscription/rate-limit-middleware';
import { creditGateErrorResponse } from '@/lib/subscription/credit-gate-response';
import { buildSideQuestionSnapshot, createSideQuestionStream, messagesForSideQuestion } from '@/lib/ai/btw/side-question';
import { parseContextRef } from '@/lib/ai/shared/buildContextRef';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

export const maxDuration = 60;
const MAX_QUESTION_CHARS = 2_000;

export async function POST(request: Request) {
  // Credit-gate reservation. Hoisted so the finally can free it on any exit between
  // the gate and the stream taking it over; once the stream starts, its settlement
  // (trackUsage) owns the release.
  let holdId: string | undefined;
  // The wallet the hold was placed on, threaded to settlement with it (WAL-5).
  let walletId: string | undefined;
  // SPEND-4: a drive rule that moved the call to another source, reported on the response.
  let spendFallback: SpendFallbackNotice | null = null;
  let holdHandedOff = false;
  try {
    const auth = await authenticateRequestWithOptions(request, { allow: ['session'] as const, requireCSRF: true });
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'ai_btw', resourceId: 'side-question', details: { reason: 'auth_failed', method: 'POST', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const userId = auth.userId;
    const body: unknown = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || !('conversationId' in body) || !('question' in body)) return NextResponse.json({ error: 'Invalid side question' }, { status: 400 });
    // Destructure to consts so the typeof narrowing below survives inside the
    // read closures passed to buildSideQuestionSnapshot (property narrowing on
    // `body` would reset inside those callbacks and fail the build).
    const { conversationId, question } = body;
    if (typeof conversationId !== 'string' || typeof question !== 'string' || !question.trim() || question.length > MAX_QUESTION_CHARS) return NextResponse.json({ error: 'Invalid side question' }, { status: 400 });
    const [conversation] = await db.select({ userId: conversations.userId, isShared: conversations.isShared, type: conversations.type, contextId: conversations.contextId, agentPageId: conversations.agentPageId }).from(conversations).where(and(eq(conversations.id, conversationId), eq(conversations.isActive, true))).limit(1);
    if (!conversation || !(await canAccessConversation(actorFromAuth(auth), conversation))) {
      auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'ai_btw', resourceId: conversationId, details: { reason: 'conversation_not_accessible', method: 'POST' }, riskScore: 0.5 });
      return deniedResponse(actorFromAuth(auth), conversation?.userId === userId ? conversation.contextId : null, NextResponse.json({ error: 'Conversation not found' }, { status: 404 }));
    }
    // A conversation created through the API spends in its agent's drive (below), which its contextId need not name: that
    // drive's organization must accept this sign-in too, as it must for a message typed on the agent's page.
    const agentPageId = conversation.type === 'client' ? conversation.agentPageId : null;
    if (agentPageId && !(await checkActorResourceAuthentication(actorFromAuth(auth), agentPageId)).allowed) {
      auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'ai_btw', resourceId: conversationId, details: { reason: 'agent_sign_in_policy', method: 'POST' }, riskScore: 0.5 });
      return deniedResponse(actorFromAuth(auth), agentPageId, NextResponse.json({ error: 'Conversation not found' }, { status: 404 }));
    }

    const trimmedQuestion = question.trim();
    const storedMessages = await messageRepository.getMessagesByConversationId(conversationId);
    // What the reservation below is sized by. What the model is shown is decided once its model is resolved.
    const wholeSnapshot = await buildSideQuestionSnapshot({ conversationId, readMessages: async () => storedMessages, readPlan: async () => null });

    // Same admission as a chat turn, keyed off the provider that will ACTUALLY run
    // (resolveProviderModel is what createAIProvider resolves too).
    const [user] = await db.select({ subscriptionTier: users.subscriptionTier, role: users.role, currentAiProvider: users.currentAiProvider, currentAiModel: users.currentAiModel }).from(users).where(eq(users.id, userId)).limit(1);
    const { provider: effectiveProvider, model: effectiveModel } = resolveProviderModel(undefined, undefined, user?.currentAiProvider, user?.currentAiModel);
    const consumerTier = toPersonalSubscriptionTier(user?.subscriptionTier);
    // A side question spends in the session of the conversation it asks about (SPEND-7):
    // a page or drive conversation's drive, the drive of its agent's page for one created through the
    // API. A global one has no drive of its own: there it spends as a message typed in the same place does, in the drive
    // the client names if they may open it, or else on their own credits (SPEND-8). A client that names none, as older
    // ones do, spends their own credits.
    // It spends the source stored on that conversation (SPEND-3), or refuses (SPEND-4).
    const contextRef = 'contextRef' in body ? parseContextRef(body.contextRef) : undefined;
    const sessionDriveId = conversation.type === 'global'
      ? (await resolveAssistantLocation(auth, contextRef, (denied) => {
        auditRequest(request, {
          eventType: 'authz.access.denied',
          userId,
          resourceType: denied.routeType === 'drive' ? 'drive' : 'page',
          resourceId: denied.routeType === 'drive' ? denied.driveId : denied.pageId,
          details: { reason: 'context_ref_denied', method: 'POST', conversationId },
          riskScore: 0.3,
        });
      })).location?.currentDrive?.id ?? null
      : await conversationSessionDriveId(conversation);
    const spend = conversationSpend(sessionDriveId, conversationId);
    // The reservation for this call. Also the ceiling on what an aborted run's
    // estimate may charge (see priceInterruptedStep).
    const holdCents = estimateChatHoldCentsForModel(effectiveModel, { inputTokens: estimateTokens(wholeSnapshot) + estimateTokens(trimmedQuestion) });
    // Prepaid credit gate BEFORE the provider is built: out_of_credits -> 402, the
    // in-flight cap -> 429. Metering-exempt providers bill on a flat external plan,
    // so they skip the gate (no hold) exactly as the chat pipeline does.
    // BYOK (ADR 0009): whose key the call runs on, decided ONCE for the gate, the provider and billing — and on
    // the conversation whose snapshot the side question carries: one that ever ran on PageSpace's key may hold an
    // org's content in its tool results, so it stays there (I10). On the person's own OpenRouter key there is no hold
    // and no charge. The drives whose prompts the chat's agent carries count too, as they do for a message typed there.
    const chatPageId = conversationPageId(conversation);
    const contentDriveIds = chatPageId ? (await getAgentContextDrives(chatPageId)).map((drive) => drive.driveId) : [];
    const keyDecision = await resolveModelKeySource({ userId, provider: effectiveProvider, driveId: sessionDriveId, contentDriveIds, conversationId });
    if (keyDecision.source === 'refused') return createByokUnavailableResponse();
    const ownKey = keyDecision.source === 'user_key';
    let entitlementTier: SubscriptionTier | undefined;
    if (!isMeteringExempt(effectiveProvider) && !ownKey) {
      const gate = await canConsumeAI(userId, consumerTier, {
        spend,
        estCostCents: holdCents,
        maxInFlight: MAX_CHAT_INFLIGHT,
      });
      if (!gate.allowed) {
        loggers.ai.warn('Side question: AI credit gate denied', { userId, reason: gate.reason });
        return creditGateErrorResponse(gate.reason, gate.refusal);
      }
      holdId = gate.holdId;
      walletId = gate.walletId;
      spendFallback = spendFallbackNotice(gate);
      entitlementTier = gate.entitlementTier;
    }

    // Entitlement exactly as a chat turn decides it, AFTER the gate: an admin-only provider is a
    // role block, a paid-tier model a tier block (a downgraded user's stored model must not keep
    // running here) — for the tier of whoever funds the source the gate just HELD (WAL-8), never a
    // separate pre-read that could judge a different source. A metering-exempt provider takes no
    // hold, so its funder is read without one. A refusal frees the hold in the finally below.
    const admission = resolveGenerationAdmission({
      provider: effectiveProvider,
      model: effectiveModel,
      subscriptionTier: entitlementTier ?? await resolveEntitlementTier(userId, consumerTier, spend),
      isAdmin: user?.role === 'admin',
      requiresProSubscription,
      ownKey,
    });
    if (!admission.allowed) {
      auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'ai_btw', resourceId: conversationId, details: { reason: admission.reason, provider: effectiveProvider, method: 'POST' }, riskScore: 0.5 });
      return admission.reason === 'provider_admin_only' ? createAdminRestrictedResponse() : createSubscriptionRequiredResponse();
    }

    const provider = await createAIProvider(userId, {}, {
      user: user ?? null,
      driveId: sessionDriveId,
      keySource: keyDecision,
      modelCall: { sessionId: auth.tokenType === 'session' ? auth.sessionId : null, conversationId },
    });
    if ('error' in provider) return NextResponse.json({ error: provider.error }, { status: provider.status });

    // The model is the person's own choice, not the one this chat runs on: earlier results and the plan's title reach it
    // only from pages it may be shown (POL-8, ADR 0009 I6).
    const actor = actorFromAuth(auth);
    const run = toolModelContext({ ...provider, keySource: keyDecision.source });
    const snapshot = await buildSideQuestionSnapshot({
      conversationId,
      readMessages: () => messagesForSideQuestion(storedMessages, run),
      readPlan: async () => {
        const chatSource = chatPageId ? { type: 'page' as const, agentPageId: chatPageId } : { type: 'global' as const };
        const reader = { userId, accessActor: actor, conversationId, chatSource, ...run };
        return (await getActivePlan(conversationId, actor, (pageId) => canViewAssistantPlanPage(reader, pageId, (id) => canUserViewPage(actor, id))))?.title ?? null;
      },
    });

    const startTime = Date.now();
    const settledHoldId = holdId;
    const settledWalletId = walletId;
    const response = createSideQuestionStream({
      model: provider.model,
      question: trimmedQuestion,
      snapshot,
      abortSignal: request.signal,
      headers: spendFallbackHeaders(spendFallback),
      onSettle: async ({ outcome, usage, steps, interruptedStep, error }) => {
        // An abort cut the one step off before the provider reported usage: bill
        // the interrupted step by the shared policy, as an estimate. Its row is
        // kept off the OpenRouter cost reconcile, which would see no generation
        // for it and refund the charge.
        try {
          const interrupted = interruptedStep && (() => {
            const inputTokens = estimateTokens(interruptedStep.promptText);
            const outputTokens = estimateTokens(interruptedStep.outputText);
            return { inputTokens, outputTokens, ...priceInterruptedStep({ model: provider.modelName, inputTokens, outputTokens, holdCents }) };
          })();
          await AIMonitoring.trackUsage({
            keySource: keyDecision.source,
            userId,
            provider: provider.provider,
            model: provider.modelName,
            source: 'chat',
            ...(interrupted
              ? {
                inputTokens: interrupted.inputTokens,
                outputTokens: interrupted.outputTokens,
                totalTokens: interrupted.inputTokens + interrupted.outputTokens,
                providerCostDollars: interrupted.costDollars,
                openrouterGenerationIds: [],
                costSource: 'estimate' as const,
              }
              : {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                totalTokens: usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) || undefined),
                providerCostDollars: extractOpenRouterCostDollars(steps),
                openrouterGenerationIds: extractOpenRouterGenerationIds(steps),
              }),
            duration: Date.now() - startTime,
            conversationId,
            success: outcome === 'finished',
            holdId: settledHoldId,
            walletId: settledWalletId,
            error: outcome === 'errored' ? (error instanceof Error ? error.message : String(error)) : undefined,
            metadata: {
              feature: 'side_question',
              outcome,
              ...(interrupted ? { abortedStep: { inputTokens: interrupted.inputTokens, outputTokens: interrupted.outputTokens, costDollars: interrupted.costDollars, capped: interrupted.capped } } : {}),
            },
          });
        } catch (trackError) {
          // trackUsage releases the hold on its own failure paths; this only keeps a
          // metering throw from surfacing as an unhandled rejection in the stream.
          loggers.ai.error('Side question: usage settlement failed', trackError as Error, { userId, conversationId });
        }
      },
    });
    // The stream's settlement owns the hold from here.
    holdHandedOff = true;
    return response;
  } finally {
    if (holdId && !holdHandedOff) void releaseHold(holdId).catch(() => {});
  }
}
