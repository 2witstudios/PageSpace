import { tool, stepCountIs } from 'ai';
import { addCallableToolsForTurn } from '@/lib/ai/core/callable-tool-surface';
import { finishTool, FINISH_TOOL_NAME } from './finish-tool';
import { finishWithReply, forceReplyStep } from '@/lib/ai/core/final-reply';
import { z } from 'zod';
import { generateText, UIMessage, type LanguageModelUsage, type ToolSet } from 'ai';
import { db } from '@pagespace/db/db'
import { eq, and, inArray, ne, sql } from '@pagespace/db/operators'
import { pages, drives } from '@pagespace/db/schema/core';
// Aliased: `messages` is used as a local variable name inside the tools below.
import { MESSAGE_SOURCE_AGENT, conversations as conversationsTable, messages as unifiedMessages } from '@pagespace/db/schema/conversations';
import { users } from '@pagespace/db/schema/auth';
import { readSummaryBeforeHistory, prepareHistoryForModel, finishModelRequest } from '@/lib/ai/core/context-assembly';
import { PERSONAL_SPEND, spendDriveId, spendFallbackFromWalletId, type SpendTarget } from '@pagespace/lib/billing/spend-target';
import { MODEL_ENTITLEMENT_MESSAGES, modelEntitlement } from '@/lib/ai/core/model-entitlement';
import { runCompaction } from '@/lib/ai/core/compaction/compaction-service';
import { canAccessConversation } from '@pagespace/lib/permissions/conversation-access';
import { accessibleConversations } from '@pagespace/lib/permissions/accessible-conversations';
import { closedImagoPagesAmong } from '@/lib/ai/core/imago-chat-access';
import { findOwnImagoHomeDriveId } from '@/lib/ai/core/imago-agent-context';
import { canActorViewPage, canActorAccessDrive, canActorConsultAgent, filterDriveIdsByMcpScope, isChatPageClosed, isMcpScoped, isRunLimitedToDrives, toolActor, withoutModelRules } from './actor-permissions';
import { listableDrives } from './listable-drives';
import { getAgentContextDrives } from '@pagespace/lib/services/drive-agent-service';
import { filterToolsForMcpScope, filterToolsForSandboxEnablement } from '@/lib/ai/core/tool-filtering';
import { createAIProvider, isProviderError, type ProviderRequest } from '@/lib/ai/core/provider-factory';
import { toolModelContext, upstreamKeySource } from '@/lib/ai/core/tool-model-context';
import { sanitizeMessagesForModel, convertDbMessageToUIMessage } from '@/lib/ai/core/message-utils';
import { messageRepository } from '@/lib/repositories/message-repository';
import { buildAssistantPersistencePayloadFromSteps } from '@/lib/ai/core/persistAssistantParts';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { DEFAULT_PROVIDER, DEFAULT_MODEL, AI_PROVIDERS, getModelDisplayName } from '@/lib/ai/core/ai-providers-config';
import type { ModelKeySource } from '@/lib/ai/core/model-key-source';
import { BYOK_KEY_MISMATCH_MESSAGE } from '@/lib/ai/core/byok-responses';
import { recordFailedOwnKeyCall } from '@/lib/ai/core/own-key-failed-call';
import { buildTimestampSystemPrompt } from '@/lib/ai/core/timestamp-utils';
import { chatForModel, closedDriveInView, drivesForModel } from '../core/drive-model-reach';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { createId } from '@paralleldrive/cuid2';
import { buildSessionTools } from './session-tools-runtime';
import { driveTools } from './drive-tools';
import { pageReadTools } from './page-read-tools';
import { guardToolResultMedia } from './tool-media-guard';
import { hasVisionCapability, getToolMediaCapabilities } from '@/lib/ai/core/model-capabilities';
import { pageWriteTools } from './page-write-tools';
import { searchTools } from './search-tools';
import { taskManagementTools } from './task-management-tools';
import { agentTools } from './agent-tools';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { AIMonitoring } from '@pagespace/lib/monitoring/ai-monitoring';
import { callAdmission } from '@pagespace/lib/billing/call-admission';
import { releaseHold } from '@pagespace/lib/billing/credit-consume';
import { isMeteringExempt } from '@pagespace/lib/ai/model-defaults';
import { estimateChatHoldCentsForModel } from '@pagespace/lib/monitoring/chat-pricing';
import { gateUserCall } from '@/lib/ai/core/user-credit-hold';
import { capStepToolPayloads } from '@/lib/ai/core/cap-step-tool-payloads';
import { appendTurnContextToLastUserMessage } from '@/lib/ai/core/prompt-assembly';
import { lostSkillsNotice } from './skill-tools';
import { agentRunSkillAccess } from '@/lib/commands/agent-skill-settings-loader';
import { createThinkingGuard } from '@/lib/ai/core/thinking-guard';

// Nesting cap. Intent is 3+ for richer agent-to-agent composition, but held at 2
// until inner stepCountIs budget is reworked — see PR #713. Raising this without
// also lowering stepCountIs risks 10k+ tool executions per top-level call.
const MAX_AGENT_DEPTH = 2;

/**
 * Get configured AI model for agent using the centralized provider factory
 * Handles provider-specific setup and fallbacks
 */
async function getConfiguredModel(
  userId: string,
  agentConfig: { aiProvider?: string | null; aiModel?: string | null; driveId: string },
  spend: SpendTarget,
  byok: {
    billedUserId: string;
    modelCall: { sessionId: string | null; conversationId: string };
    /** The drives whose prompts the consult injects (the agent's includeContext member drives): content too. */
    contextDriveIds: readonly string[];
    /**
     * The key the CALLING model run is on, when a model run calls (absent for a person-driven entry such as a channel
     * mention, whose gate decided on its own). The consult's question comes from that run and its answer goes back to
     * it, so the two keys must agree (ADR 0009 I6, I10).
     */
    parentKeySource?: ModelKeySource;
  },
) {
  const { aiProvider, aiModel } = agentConfig;

  // Use default provider/model if agent doesn't have specific configuration
  const selectedProvider = aiProvider || DEFAULT_PROVIDER;
  const selectedModel = aiModel || DEFAULT_MODEL;

  const providerRequest: ProviderRequest = {
    selectedProvider,
    selectedModel,
  };

  // POL-8: the org of the drive this call runs in (its spend drive; none for personal spend) AND the org of the
  // consulted agent's own drive, whose content (its prompt, its pages) reaches the model whoever calls.
  // BYOK (ADR 0009): a key may only ever be the FUNDER's. The factory decides on the caller's key only when the
  // caller is also who pays; a consult funded by someone else (a manual Run's presser) stays managed.
  // The key decision also counts the context drives whose prompts reach the model (ADR 0009 I6): an org's keeps the
  // consult on PageSpace's key.
  // A caller on PageSpace's key keeps the consult there: its question may carry an org's content.
  const forceManaged = byok.billedUserId !== userId || byok.parentKeySource === 'managed';
  const providerResult = await createAIProvider(userId, providerRequest, {
    driveId: spendDriveId(spend),
    contentDriveIds: [agentConfig.driveId],
    keyOnlyContent: { driveIds: byok.contextDriveIds },
    modelCall: byok.modelCall,
    ...(forceManaged ? { keySource: { source: 'managed' } as const } : {}),
  });

  if (isProviderError(providerResult)) {
    throw new Error(providerResult.error);
  }
  // A caller on the person's own key cannot take an answer made on PageSpace's key: that answer may carry an org's
  // content (the agent's drive, its context drives, its own reads), and it would go back to the person's key.
  if (byok.parentKeySource === 'user_key' && providerResult.keySource !== 'user_key') {
    throw new Error(BYOK_KEY_MISMATCH_MESSAGE);
  }

  // The pro-model gate, for the tier of whoever funds this consult (WAL-8, POL-8): the drive wallet's root owner for a
  // mention reply or an in-drive consult, the caller's own on their own credits. Keyed on the model that will run.
  // On the person's own key they pay OpenRouter directly: no PageSpace tier gates the model (admin-only still applies).
  const entitlement = await modelEntitlement({ userId, provider: providerResult.provider, model: providerResult.modelName, spend, ownKey: providerResult.keySource === 'user_key' });
  if (!entitlement.allowed) {
    throw new Error(MODEL_ENTITLEMENT_MESSAGES[entitlement.reason]);
  }

  return providerResult;
}

/**
 * The session family, built ONCE and reused.
 *
 * Every other entry in `availableTools` is a module-level constant; this one is
 * a factory call, so without the cache each mention-triggered turn rebuilt the
 * whole family just to look one name up. The tools hold no per-request state —
 * they read the caller off `experimental_context` at execute time — so a single
 * instance is the same instance a fresh call would have produced. Lazy rather
 * than module-level to keep the import cycle this construction exists to avoid.
 */
let sessionToolsCache: ReturnType<typeof buildSessionTools> | null = null;
function getSessionTools(): ReturnType<typeof buildSessionTools> {
  sessionToolsCache ??= buildSessionTools();
  return sessionToolsCache;
}

/**
 * Filter tools for agent configuration
 */
function filterToolsForAgent(enabledTools: string[] | null): Record<string, unknown> {
  if (!enabledTools || enabledTools.length === 0) {
    return {}; // No tools enabled
  }
  
  // Construct available tools from individual modules to avoid circular dependency
  const availableTools = {
    ...driveTools,
    ...pageReadTools,
    ...pageWriteTools,
    ...searchTools,
    ...taskManagementTools,
    ...agentTools,
    // The session family, so an @-mentioned agent can delegate like any other.
    // It was absent for a structural reason that is now gone: this engine runs
    // detached from any request (a channel message triggers it), and dispatch
    // used to require the calling user's live browser credential — so
    // spawn_session/send_session could only ever have refused here. Dispatch
    // signs its own hop now. Still gated per agent by `enabledTools` below, so
    // adding it here widens nothing on its own.
    ...getSessionTools(),
    // Note: Not including agentCommunicationTools to prevent infinite recursion
  };
  
  const filteredTools: Record<string, unknown> = {};
  
  for (const toolName of enabledTools) {
    if (availableTools[toolName as keyof typeof availableTools]) {
      filteredTools[toolName] = availableTools[toolName as keyof typeof availableTools];
    }
  }
  
  return filteredTools;
}

/**
 * Log agent interaction for audit trail
 */
async function logAgentInteraction(params: {
  requestingUserId: string;
  requestingAgent?: string;
  targetAgent: string;
  question: string;
  success: boolean;
  error?: string;
}) {
  try {
    loggers.ai.info('Agent-to-Agent interaction', {
      requestingUserId: params.requestingUserId,
      requestingAgent: params.requestingAgent,
      targetAgent: params.targetAgent,
      question: params.question.substring(0, 100),
      success: params.success,
      error: params.error
    });
  } catch (error) {
    loggers.ai.error('Failed to log agent interaction:', error as Error);
  }
}

/** The page an agent sits under, when the actor can view it. */
async function viewableParent(context: ToolExecutionContext, parentId: string | null) {
  if (!parentId || !(await canActorViewPage(context, parentId))) return undefined;
  const [parent] = await db.select({ id: pages.id, title: pages.title }).from(pages).where(eq(pages.id, parentId));
  return parent;
}

/** Set `hasConversationHistory` on the agents that have messages in a conversation the actor, and its credential, can open. */
async function markConversationHistory(context: ToolExecutionContext, agents: { id: string; hasConversationHistory: boolean }[]) {
  const closed = await closedImagoPagesAmong(isRunLimitedToDrives(context), agents.map((agent) => agent.id));
  const open = agents.filter((agent) => !closed.has(agent.id));
  if (open.length === 0) return;
  const rows = await db
    .selectDistinct({ agentId: conversationsTable.contextId })
    .from(conversationsTable)
    .innerJoin(unifiedMessages, eq(unifiedMessages.conversationId, conversationsTable.id))
    .where(await accessibleConversations(toolActor(context), and(
      eq(conversationsTable.type, 'page'),
      inArray(conversationsTable.contextId, open.map((agent) => agent.id)),
    )!));
  const withHistory = new Set(rows.map((row) => row.agentId));
  for (const agent of open) agent.hasConversationHistory = withHistory.has(agent.id);
}

export const agentCommunicationTools = {
  /**
   * List all AI agents in a specific drive
   */
  list_agents: tool({
    description: 'List all AI agents in a specific drive. Returns only AI_CHAT pages with their configuration.',
    inputSchema: z.object({
      driveId: z.string().describe('The unique ID of the drive to list agents from'),
      driveSlug: z.string().optional().describe('The drive slug for semantic context (e.g., "marketing", "dev-tools")'),
      includeSystemPrompt: z.boolean().optional().default(false).describe('Include the full system prompt for each agent'),
      includeTools: z.boolean().optional().default(true).describe('Include the list of enabled tools for each agent'),
    }),
    execute: async ({ driveId, driveSlug, includeSystemPrompt, includeTools }, { experimental_context }) => {
      const executionContext = experimental_context as ToolExecutionContext;
      const userId = executionContext?.userId;
      
      if (!userId) {
        throw new Error('User authentication required');
      }
      
      try {
        // Get the drive info
        const [drive] = await db
          .select({ id: drives.id, name: drives.name, ownerId: drives.ownerId })
          .from(drives)
          .where(eq(drives.id, driveId));
        
        if (!drive) {
          throw new Error(`Drive with ID "${driveId}" not found`);
        }

        if (!await canActorAccessDrive(executionContext, driveId)) {
          throw new Error(`You don't have access to the drive with ID "${driveId}"`);
        }

        // Query all AI agents in the drive
        const agents = await db
          .select({
            id: pages.id,
            title: pages.title,
            systemPrompt: pages.systemPrompt,
            enabledTools: pages.enabledTools,
            aiProvider: pages.aiProvider,
            aiModel: pages.aiModel,
            parentId: pages.parentId,
            createdAt: pages.createdAt,
          })
          .from(pages)
          .where(and(
            eq(pages.driveId, driveId),
            eq(pages.type, 'AI_CHAT'),
            eq(pages.isTrashed, false)
          ))
          .orderBy(pages.title);
        
        // Filter agents based on user permissions
        const accessibleAgents = [];
        for (const agent of agents) {
          const canView = await canActorViewPage(executionContext, agent.id);
          if (canView) {
            const parent = await viewableParent(executionContext, agent.parentId);
            
            accessibleAgents.push({
              id: agent.id,
              title: agent.title,
              path: `/${driveSlug || 'drive'}/${agent.title}`,
              systemPrompt: includeSystemPrompt ? agent.systemPrompt : undefined,
              enabledTools: includeTools ? (agent.enabledTools as string[] | null) : undefined,
              aiProvider: agent.aiProvider,
              aiModel: agent.aiModel,
              hasConversationHistory: false,
              parentId: parent?.id,
              parentTitle: parent?.title,
            });
          }
        }
        await markConversationHistory(executionContext, accessibleAgents);
        
        return {
          success: true,
          driveId: drive.id,
          driveName: drive.name,
          agents: accessibleAgents,
          count: accessibleAgents.length,
          summary: `Found ${accessibleAgents.length} AI agent${accessibleAgents.length === 1 ? '' : 's'} in ${drive.name}`
        };
        
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        loggers.ai.error('Failed to list agents:', { error: errorMessage, driveId });
        
        return {
          success: false,
          error: errorMessage,
          driveId,
          agents: [],
          count: 0,
          summary: 'Failed to list agents'
        };
      }
    },
  }),

  /**
   * List all AI agents across all accessible drives
   */
  multi_drive_list_agents: tool({
    description: 'List all AI agents across ALL accessible drives. Useful for discovering agents throughout your entire workspace.',
    inputSchema: z.object({
      includeSystemPrompt: z.boolean().optional().default(false).describe('Include the full system prompt for each agent'),
      includeTools: z.boolean().optional().default(true).describe('Include the list of enabled tools for each agent'),
      groupByDrive: z.boolean().optional().default(true).describe('Group results by drive for better organization'),
    }),
    execute: async ({ includeSystemPrompt, includeTools, groupByDrive }, { experimental_context }) => {
      const executionContext = experimental_context as ToolExecutionContext;
      const userId = executionContext?.userId;
      
      if (!userId) {
        throw new Error('User authentication required');
      }
      
      try {
        const { drives: userDrives, note } = await listableDrives(executionContext);
        // Those drives have passed the model rules: what is in them is judged by the other checks alone.
        const reach = withoutModelRules(executionContext);

        let totalAgentCount = 0;
        const agentsByDrive = [];
        const allAgents = [];
        
        for (const drive of userDrives) {
          // Query AI agents in this drive
          const agents = await db
            .select({
              id: pages.id,
              title: pages.title,
              systemPrompt: pages.systemPrompt,
              enabledTools: pages.enabledTools,
              aiProvider: pages.aiProvider,
              aiModel: pages.aiModel,
              parentId: pages.parentId,
              createdAt: pages.createdAt,
            })
            .from(pages)
            .where(and(
              eq(pages.driveId, drive.id),
              eq(pages.type, 'AI_CHAT'),
              eq(pages.isTrashed, false)
            ))
            .orderBy(pages.title);
          
          const driveAgents = [];
          for (const agent of agents) {
            const canView = await canActorViewPage(reach, agent.id);
            if (canView) {
              const parent = await viewableParent(reach, agent.parentId);
              
              const agentData = {
                id: agent.id,
                title: agent.title,
                driveId: drive.id,
                driveName: drive.name,
                path: `/${drive.slug}/${agent.title}`,
                systemPrompt: includeSystemPrompt ? agent.systemPrompt : undefined,
                enabledTools: includeTools ? (agent.enabledTools as string[] | null) : undefined,
                aiProvider: agent.aiProvider,
                aiModel: agent.aiModel,
                hasConversationHistory: false,
                parentId: parent?.id,
                parentTitle: parent?.title,
              };
              
              driveAgents.push(agentData);
              allAgents.push(agentData);
              totalAgentCount++;
            }
          }
          
          if (driveAgents.length > 0) {
            agentsByDrive.push({
              driveId: drive.id,
              driveName: drive.name,
              driveSlug: drive.slug,
              agentCount: driveAgents.length,
              agents: driveAgents
            });
          }
        }
        
        await markConversationHistory(executionContext, allAgents);

        if (groupByDrive) {
          return {
            success: true,
            totalCount: totalAgentCount,
            driveCount: agentsByDrive.length,
            summary: `Found ${totalAgentCount} AI agent${totalAgentCount === 1 ? '' : 's'} across ${agentsByDrive.length} drive${agentsByDrive.length === 1 ? '' : 's'}`,
            agentsByDrive,
            ...(note && { note }),
          };
        } else {
          return {
            success: true,
            totalCount: totalAgentCount,
            driveCount: agentsByDrive.length,
            summary: `Found ${totalAgentCount} AI agent${totalAgentCount === 1 ? '' : 's'} across ${agentsByDrive.length} drive${agentsByDrive.length === 1 ? '' : 's'}`,
            agents: allAgents,
            ...(note && { note }),
          };
        }
        
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        loggers.ai.error('Failed to list agents across drives:', { error: errorMessage });
        
        return {
          success: false,
          error: errorMessage,
          totalCount: 0,
          driveCount: 0,
          summary: 'Failed to list agents',
          agentsByDrive: [],
          agents: []
        };
      }
    },
  }),

};

/** The invoke-an-agent engine's input — see {@link executeAskAgent}. */
export interface AskAgentInput {
  /** Semantic path to the agent (e.g. "/finance/Budget Analyst") for context and readability. */
  agentPath: string;
  /** Unique ID of the AI agent page to consult. */
  agentId: string;
  /** The question or request for the target agent. */
  question: string;
  /** Additional context about why the question is being asked. */
  context?: string;
  /** Continue an existing conversation; absent mints a new one. */
  conversationId?: string;
  /**
   * Recent image attachments (e.g. from channel context) for visual context.
   * The count cap mirrors the human-upload limit (validate-image-parts.ts);
   * URLs must be https:// or data: — the caller (an internal surface, today
   * only the channel-mention responder) enforces both by construction.
   */
  imageAttachments?: Array<{ url: string; mediaType: string; filename?: string }>;
  /**
   * The question is a person's own message (a channel mention). Set by the caller, never read off the page in view.
   * Left out, the question is stored as written by an agent, so it never counts as the person's words.
   */
  askedByPerson?: boolean;
}

/** The agent a run belongs to: the one that is consulting, or the page whose chat this is. Null when that is no agent. */
async function callingAgentId(context: ToolExecutionContext): Promise<string | null> {
  const pageId = (context as ToolExecutionContext & { currentAgentId?: string }).currentAgentId ?? context.chatSource?.agentPageId;
  if (!pageId) return null;
  const [agent] = await db.select({ id: pages.id }).from(pages).where(and(eq(pages.id, pageId), eq(pages.type, 'AI_CHAT')));
  return agent?.id ?? null;
}

/**
 * The internal INVOKE-AN-AGENT engine: run one synchronous consult against a
 * target agent — its own config, tools, history and billing — and return the
 * reply. This is NO LONGER A TOOL: the model-facing surface it used to carry
 * (`ask_agent`) was absorbed by the session family (`spawn_session`/
 * `send_session` with `wait: true` — one worker primitive instead of two
 * consult shapes). The engine itself survives verbatim for the
 * channel-mention responder, which needs exactly this inline, ephemeral
 * generate — a mention reply is not a worker session.
 */
export async function executeAskAgent(
  { agentPath, agentId, question, context, conversationId, imageAttachments, askedByPerson = false }: AskAgentInput,
  // Callers historically passed the AI-SDK tool-options shape; only the
  // execution context matters here, the rest is tolerated for compatibility.
  { experimental_context }: { experimental_context?: unknown; toolCallId?: string; messages?: unknown[] },
): Promise<Record<string, unknown>> {
      const executionContext = experimental_context as ToolExecutionContext;
      const userId = executionContext?.userId;
      
      if (!userId) {
        throw new Error('User authentication required for agent consultation');
      }
      
      // Track call depth to prevent infinite recursion
      const callDepth = (executionContext as ToolExecutionContext & { agentCallDepth?: number })?.agentCallDepth || 0;
      if (callDepth >= MAX_AGENT_DEPTH) {
        throw new Error(`Maximum agent consultation depth (${MAX_AGENT_DEPTH}) exceeded`);
      }
      
      const startTime = Date.now();
      
      try {
        // 1. Validate target agent exists and is AI_CHAT type
        const targetAgent = await db.query.pages.findFirst({
          where: and(
            eq(pages.id, agentId),
            eq(pages.type, 'AI_CHAT'),
            eq(pages.isTrashed, false)
          ),
        });
        
        if (!targetAgent) {
          await logAgentInteraction({
            requestingUserId: userId,
            requestingAgent: executionContext?.locationContext?.currentPage?.id,
            targetAgent: agentId,
            question,
            success: false,
            error: 'Agent not found'
          });
          throw new Error(`AI agent with ID "${agentId}" not found or is not an AI chat agent`);
        }
        
        // 2. Check actor permissions — the shared consult rule (view the agent
        // page, OR it is a guest agent of the drive the actor is operating in
        // and the actor can access that drive), so a guest agent @-mentioned
        // in a channel of a drive it belongs to is not refused here after the
        // responder already admitted it. A refusal answers as an unknown agent.
        const canConsult = await canActorConsultAgent(executionContext, agentId)
          && !await isChatPageClosed(executionContext, agentId);
        if (!canConsult) {
          await logAgentInteraction({
            requestingUserId: userId,
            requestingAgent: executionContext?.locationContext?.currentPage?.id,
            targetAgent: agentId,
            question,
            success: false,
            error: 'Permission denied'
          });
          throw new Error(`AI agent with ID "${agentId}" not found or is not an AI chat agent`);
        }

        // 3. Create or use existing conversation
        const activeConversationId = conversationId || createId();

        // Eagerly ensure a conversations row exists so this conversation is
        // listable via GET .../conversations (same fix as the consult route,
        // #1837 finding #1) — without it, chat_messages are persisted but the
        // listing query's ownership join never matches. A failure stops the
        // consult: nothing below may run without knowing whose row this is.
        const createOutcome = await conversationRepository.createConversation(activeConversationId, userId, agentId);
        if (createOutcome !== 'created') {
          // The id already names a conversation: continue it only if the actor may open it and it is this agent's.
          // Every refusal reads the same, whatever the id names.
          const existing = await conversationRepository.getConversation(activeConversationId);
          const continues = existing?.isActive && existing.type === 'page' && existing.contextId === agentId
            && await canAccessConversation(toolActor(executionContext), existing);
          if (!continues) throw new Error(`Conversation "${activeConversationId}" not found`);
        }

        // 4. Load conversation history if continuing an existing conversation
        const summaryState = await readSummaryBeforeHistory(activeConversationId, { source: 'page', pageId: agentId }, { id: userId });
        let messages: UIMessage[] = [];
        if (conversationId) {
          // Load existing conversation history. Excludes 'streaming' placeholders — this
          // feeds the target agent's own model context. See Server Stream Durability epic PR 2.
          //
          // Unified `messages` table since the merge (Phase 4 / D6). The agent
          // predicate is preserved — it stops a caller pairing a conversation
          // id with an agent it does not belong to — but reads
          // `conversations.contextId` instead of the transitional
          // `messages.pageId`.
          const dbMessages = await db
            .select({
              id: unifiedMessages.id,
              // The agent page, taken from the conversation rather than the
              // transitional column, so this reader survives its removal.
              pageId: sql<string>`${conversationsTable.contextId}`,
              userId: unifiedMessages.userId,
              role: unifiedMessages.role,
              content: unifiedMessages.content,
              createdAt: unifiedMessages.createdAt,
              isActive: unifiedMessages.isActive,
              editedAt: unifiedMessages.editedAt,
              messageType: unifiedMessages.messageType,
              toolCalls: unifiedMessages.toolCalls,
              toolResults: unifiedMessages.toolResults,
              status: unifiedMessages.status,
            })
            .from(unifiedMessages)
            .innerJoin(conversationsTable, eq(conversationsTable.id, unifiedMessages.conversationId))
            .where(and(
              eq(conversationsTable.type, 'page'),
              eq(conversationsTable.contextId, agentId),
              eq(conversationsTable.isActive, true),
              eq(unifiedMessages.conversationId, conversationId),
              eq(unifiedMessages.isActive, true),
              ne(unifiedMessages.status, 'streaming')
            ))
            .orderBy(unifiedMessages.createdAt);

          messages = await Promise.all(dbMessages.map(convertDbMessageToUIMessage));

          loggers.ai.debug('Loaded conversation history for ask_agent:', {
            conversationId,
            messageCount: messages.length,
            agentId
          });
        }

        // 5. Build and save the user's question message
        const userMessageId = createId();
        const targetHasVision = hasVisionCapability(targetAgent.aiModel || DEFAULT_MODEL);
        const attachments = imageAttachments ?? [];
        const attachmentCount = attachments.length;
        const hasImageAttachments = attachmentCount > 0;
        const attachmentNoun = attachmentCount === 1 ? 'image attachment' : 'image attachments';
        // Past tense throughout: this note is replayed on every later turn of
        // this conversation, but the file parts themselves are never persisted
        // (see below) — "is/are attached" would read as still-true on replay.
        const visionNote = !hasImageAttachments
          ? ''
          : targetHasVision
            ? `\n\n[${attachmentCount} ${attachmentNoun} from recent channel context ${attachmentCount === 1 ? 'was' : 'were'} attached to this message.]`
            : `\n\n[${attachmentCount} ${attachmentNoun} ${attachmentCount === 1 ? 'was' : 'were'} provided but this agent's model does not support vision, so ${attachmentCount === 1 ? 'it' : 'they'} could not be viewed.]`;
        const userMessageContent = `${context ? `Context: ${context}\n\n` : ''}${question}${visionNote}`;
        const imageFileParts = hasImageAttachments && targetHasVision
          ? attachments.map((attachment) => ({
              type: 'file' as const,
              url: attachment.url,
              mediaType: attachment.mediaType,
              filename: attachment.filename,
            }))
          : [];
        // The image file parts carry presigned URLs that expire within the
        // hour, so they ride only on the in-memory message for THIS model
        // request. Persisting them would replay dead URLs into every later
        // request on this conversation once the TTL lapses; the durable
        // visionNote in the text keeps the history coherent instead.
        const userMessage: UIMessage = {
          id: userMessageId,
          role: 'user' as const,
          parts: [
            {
              type: 'text',
              text: userMessageContent
            },
          ]
        };
        const modelUserMessage: UIMessage = { ...userMessage, parts: [...userMessage.parts, ...imageFileParts] };

        const sourceAgentId = askedByPerson ? null : await callingAgentId(executionContext);

        // Add user message to conversation
        messages.push(modelUserMessage);

        // 6. Sanitize messages for AI model
        const sanitizedMessages = sanitizeMessagesForModel(messages);
        
        // 7. Build system prompt with agent configuration
        let systemPrompt = targetAgent.systemPrompt || '';

        // Prepend context from any other drives this agent is a member of with
        // includeContext enabled. Lives here (rather than in each caller) so
        // every ask_agent path — direct tool calls and the channel-mention
        // responder, which invokes this same execute — gets the same drive
        // context uniformly. Scope-filtered so a scoped MCP caller can't pull
        // a member drive's prompt outside its own token scope.
        // Which of them the agent's model may be shown is settled below, once that model is resolved.
        let contextDrives: Awaited<ReturnType<typeof getAgentContextDrives>> = [];
        try {
          const allContextDrives = await getAgentContextDrives(agentId);
          const allowedIds = new Set(filterDriveIdsByMcpScope(executionContext, allContextDrives.map((d) => d.driveId)));
          contextDrives = allContextDrives.filter((d) => allowedIds.has(d.driveId));
        } catch (error) {
          loggers.ai.error('ask_agent: Failed to fetch member-drive context', error as Error);
        }
        // BYOK (ADR 0009 I6): every drive whose prompt may reach the model takes part in the key decision below.
        const contextDriveIds = contextDrives.map((d) => d.driveId);

        // Add timestamp context (using user's timezone from execution context)
        systemPrompt += '\n\n' + buildTimestampSystemPrompt(executionContext?.timezone);

        // 8. Get configured model for agent
        // The consumer the turn's gate bound (a manual Run's presser), else the caller (review #2817 P2-3):
        // the one person who funds this consult, whose own model key may pay for it (ADR 0009).
        const billedUserId = executionContext?.creditSpend?.userId ?? userId;
        const providerResult = await getConfiguredModel(userId, {
          aiProvider: targetAgent.aiProvider,
          aiModel: targetAgent.aiModel,
          driveId: targetAgent.driveId,
        }, executionContext?.creditSpend?.spend ?? PERSONAL_SPEND, {
          billedUserId,
          modelCall: { sessionId: executionContext?.authSessionId ?? null, conversationId: activeConversationId },
          contextDriveIds,
          parentKeySource: upstreamKeySource(executionContext),
        });
        const { model, provider: resolvedProvider, modelName: resolvedModelName } = providerResult;

        const shownContext = await drivesForModel(contextDrives.map((d) => ({ ...d, id: d.driveId })), toolModelContext(providerResult));
        systemPrompt = shownContext.drives
          .map((d) => `## DRIVE CONTEXT: ${d.driveName}\n\n${d.drivePrompt}\n\n---\n\n`)
          .join('') + systemPrompt;

        // Add location context if available (drive and page awareness), when the CONSULTED agent's model may be shown it
        // (POL-8): the caller may run on another model.
        const viewed = executionContext?.locationContext ?? null;
        const loc = viewed && !(await closedDriveInView(viewed, new Set(), toolModelContext(providerResult))) ? viewed : null;
        if (loc) {
          if (loc.currentDrive) {
            systemPrompt += `\n\nCONTEXT AWARENESS:\n`;
            systemPrompt += `• Current Drive: ${loc.currentDrive.name} (${loc.currentDrive.slug})\n`;
            systemPrompt += `• Drive ID: ${loc.currentDrive.id}\n`;
            if (loc.currentPage) {
              systemPrompt += `• Current Page: ${loc.currentPage.title}\n`;
              systemPrompt += `• Page Type: ${loc.currentPage.type}\n`;
              systemPrompt += `• Page Path: ${loc.currentPage.path}\n`;
            }
            if (loc.breadcrumbs && loc.breadcrumbs.length > 0) {
              systemPrompt += `• Breadcrumb Path: ${loc.breadcrumbs.join(' > ')}\n`;
            }
            systemPrompt += `\nYou are operating within this context. Use this drive and page information when using tools like list_pages, create_page, etc. Default to the current drive (${loc.currentDrive.id}) unless explicitly told otherwise.`;
          }
        }

        // Add cross-agent context
        systemPrompt += `\n\nYou are being consulted by another agent or user${loc?.currentPage?.title ? ` (${loc.currentPage.title})` : ''}. This is a persistent conversation - you have access to the full conversation history. Respond helpfully based on your expertise and the conversation context.`;

        // Save the question once the model is built: a consult refused there (an org policy, the plan, or the key the
        // caller is on) leaves nothing in the conversation, and a managed one has already been marked as such by the
        // factory, before its question is stored (ADR 0009 I10).
        await messageRepository.savePageMessage({
          messageId: userMessageId,
          pageId: agentId,
          conversationId: activeConversationId,
          userId: userId, // Track which user (via calling agent) asked the question
          role: 'user',
          content: userMessageContent,
          sourceAgentId, // Track which AI agent sent this message (for agent-to-agent communication)
          ...(askedByPerson ? {} : { source: MESSAGE_SOURCE_AGENT }),
          uiMessage: userMessage, // Durable parts only — transient presigned image parts are deliberately excluded
        });
        // BYOK: the factory's decision drives the gate and billing below — no hold, no charge on the person's key.
        const askKeySource = providerResult.keySource ?? 'managed';

        // 9. Filter tools for agent. Nested calls inherit the top-level caller's MCP
        // drive scope via nestedContext below, so a scoped token must not be able to
        // reach create_drive (or other account-level-only tools) through a consulted
        // agent's enabledTools either — same listing gate as the top-level routes.
        //
        // The per-agent SANDBOX SWITCH applies here too (issue #2460). This path
        // built its own tool set — allowlist + MCP scope — and never asked
        // `pages.sandboxEnabled`, so an agent with the switch OFF was handed the
        // shell family (`spawn_shell` and friends ride the session family this
        // engine registers) the moment someone @-mentioned it, while the same
        // agent in a page chat correctly saw none of them. `canRunCode` still
        // refused the actual execution, so this was a contradiction in
        // configuration rather than a way into the sandbox — but
        // `tool-filtering.ts` says it plainly: the switch gates BOTH at listing
        // time and at request time, and hiding a tool from a picker is not a
        // gate. One surface may not answer differently from the others.
        const agentTools = await addCallableToolsForTurn({
          tools: filterToolsForSandboxEnablement(
            filterToolsForMcpScope(
              filterToolsForAgent(targetAgent.enabledTools as string[] | null),
              isMcpScoped(executionContext),
            ),
            Boolean(targetAgent.sandboxEnabled),
          ) as ToolSet,
          allowlist: (targetAgent.enabledTools as string[] | null) ?? null,
          actor: toolActor(executionContext),
          driveId: targetAgent.driveId,
        });

        // try/catch: resolver failures degrade to built-in tools only rather than hard-failing the call
        let integrationTools: Record<string, unknown> = {};
        try {
          const { resolvePageAgentIntegrationTools } = await import('@/lib/ai/core/integration-tool-resolver');
          integrationTools = await resolvePageAgentIntegrationTools({
            agentId,
            actor: toolActor(executionContext),
            driveId: targetAgent.driveId,
            currentTools: agentTools,
            contextDriveId: loc?.currentDrive?.id ?? null,
            allowedDriveIds: executionContext.mcpAllowedDriveIds ?? [],
          });
        } catch (error) {
          loggers.ai.error('ask_agent: failed to resolve integration tools, falling back to built-in tools only', error as Error);
        }
        // Key order is already deterministic — agentTools filters the module-constant
        // base map (stable insertion order) and the integration resolver returns
        // sorted keys — so the serialized tool bytes are prefix-cache-stable without
        // re-sorting here (same guarantee as the chat/global route merges).
        // Guard against stale tool-result media (read_page images/PDFs, browser
        // screenshots delivered on an earlier turn) being re-embedded when history
        // is re-converted for a model or provider that cannot take them (e.g. the
        // agent's configured model changed since). The consulted agent's own model
        // decides what its tools may show it, never the caller's.
        const targetModelCapabilities = {
          ...getToolMediaCapabilities(resolvedModelName, resolvedProvider),
          hasTools: true,
          model: resolvedModelName,
          provider: resolvedProvider,
        };
        const allAgentTools = guardToolResultMedia({ ...agentTools, ...integrationTools }, targetModelCapabilities);

        // 10. Create enhanced execution context for nested calls
        // Preserve locationContext so nested agents know which drive/page they're operating in
        // Include chain tracking for activity logging (Tier 1)
        //
        // `conversationId`, `assistantMessageId` and `chatSource` are the CALLER's, by design (SLP-1.5
        // audit): a nested run acts as the parent turn (see resolveActingAgentId), so its conversation-
        // bound tools bind to the parent's real, persisted conversation. A wakeup it schedules resumes
        // the caller in the conversation the person is in; notify_user links the caller's reply.
        // Binding them to `activeConversationId` would need the consulted agent's identity too, or
        // decideBinding refuses it as another agent's conversation.
        //
        // A person's own Imago they asked directly (a channel mention) has no parent turn to act as. Its tools run as
        // Imago in this chat, as on its own page, so the drives its person keeps it out of stay closed to it.
        const asOwnImago = askedByPerson && (await findOwnImagoHomeDriveId(userId, agentId)) !== null;
        const nestedContext = {
          ...executionContext,
          ...(asOwnImago
            ? { conversationId: activeConversationId, chatSource: { type: 'page' as const, agentPageId: agentId, agentTitle: targetAgent.title } }
            : {}),
          // POL-8: the consulted agent's tools run under the model IT resolved, never the caller's.
          ...toolModelContext(providerResult),
          // So do its capabilities: read_page decides whether to show images and PDFs from these.
          modelCapabilities: targetModelCapabilities,
          // And its skills: its owner's choice for it and the tools it has here (#3554).
          skillAccess: await agentRunSkillAccess(targetAgent, { userId, toolNames: Object.keys(allAgentTools) }),
          // A caller's reserved hold is this call's alone: nothing nested inside it may reuse it.
          ...(executionContext?.creditSpend
            ? { creditSpend: { ...executionContext.creditSpend, reservedHoldId: undefined } }
            : {}),
          agentCallDepth: callDepth + 1,
          currentAgentId: agentId,
          locationContext: executionContext?.locationContext, // Explicitly preserve location context
          // Chain tracking for audit trail
          parentAgentId: executionContext?.locationContext?.currentPage?.id,
          parentConversationId: executionContext?.conversationId,
          agentChain: [
            ...(executionContext?.agentChain || []),
            agentId,
          ],
          requestOrigin: 'agent' as const,
        } as ToolExecutionContext & { agentCallDepth: number; currentAgentId: string };
        
        // 10b. Sliding-window compaction — fire-and-forget after generateText because
        // after() from next/server is unavailable inside tool execution mid-stream.
        // Role lookup is best-effort: if the query fails, compaction simply won't fire
        // (canUseCompaction returns false for role:null → exact legacy behaviour).
        let callerUserRole: string | null = null;
        try {
          const [callerUserRow] = await db
            .select({ role: users.role })
            .from(users)
            .where(eq(users.id, userId));
          callerUserRole = callerUserRow?.role ?? null;
        } catch {
          // Fallback: role unknown → non-admin path
        }
        // Budget against the EXACT tool set generateText will receive below —
        // the tool-enabled branch adds finishTool, and undercounting schema
        // bytes here could pass context-window prep yet exceed the model limit
        // at generation time.
        const executionTools =
          Object.keys(allAgentTools).length > 0
            ? ({ ...allAgentTools, ...finishTool } as Record<string, unknown>)
            : (allAgentTools as Record<string, unknown>);

        // Full seam (sanitize → compact → elide): sub-agent histories accumulate the
        // same stale read-tool outputs as top-level chats, so they get the same
        // chunk-aligned elision treatment, not just compaction. The seam re-sanitizes
        // internally, which is idempotent over sanitizedMessages.
        //
        // An earlier consult may have run on another model than this one: this model is shown the results and the summary
        // it may be shown (POL-8).
        const chat = await chatForModel(sanitizedMessages, targetAgent, toolActor(executionContext), toolModelContext(providerResult));
        const prepared = await prepareHistoryForModel({
          history: chat.history,
          storedHistory: sanitizedMessages,
          turnModelOnly: true,
          maySeeSummary: chat.maySeeSummary,
          conversationId: activeConversationId,
          source: 'page',
          pageId: agentId,
          summaryState,
          model: resolvedModelName,
          provider: resolvedProvider,
          systemPrompt,
          tools: executionTools,
          user: { id: userId, role: callerUserRole },
          // A compaction of this conversation spends where the call that runs this agent
          // spends (SPEND-7): its gate reserves on the caller's target, a mention's drive
          // wallet or nothing (SPEND-6). With no gated caller it is personal (SPEND-8).
          spend: executionContext?.creditSpend?.spend ?? PERSONAL_SPEND,
          // BYOK: the compaction this consult schedules decides as the consult did (ADR 0009).
          keySource: askKeySource,
        });
        const { modelMessages } = await finishModelRequest({ prepared, tools: executionTools as ToolSet });
        const agentModelMessages = appendTurnContextToLastUserMessage(
          modelMessages,
          await lostSkillsNotice(prepared.lostSkills, nestedContext, Object.keys(executionTools)),
        );

        // 10c. Reserve BEFORE the sub-agent runs (WAL-6a, SPEND-1): its tool loop is a model call of
        // its own, up to 20 steps, so it holds an estimate against the wallet the caller's turn
        // resolved (a follow-on target: that source or a refusal by name, never a fallback of its own;
        // a mention's drive wallet; personal with no gated caller) and settles that hold. A wallet
        // that cannot cover it refuses the consultation and charges nothing.
        const askSpend = executionContext?.creditSpend?.spend ?? PERSONAL_SPEND;
        const admission = callAdmission({
          meteringExempt: isMeteringExempt(resolvedProvider) || askKeySource === 'user_key',
          spend: askSpend,
          estCostCents: estimateChatHoldCentsForModel(resolvedModelName),
        });
        // The channel mention responder already reserved this reply (one hold per reply): settle on it.
        const reservedHoldId = executionContext?.creditSpend?.reservedHoldId;
        let holdId: string | undefined = reservedHoldId;
        let settleWalletId: string | undefined = reservedHoldId ? executionContext?.creditSpend?.walletId : undefined;
        if (admission.gate && !reservedHoldId) {
          const gate = await gateUserCall(billedUserId, { spend: admission.spend, estCostCents: admission.estCostCents });
          if (!gate.allowed) {
            loggers.ai.info('ask_agent refused by the credit gate', { agentId, userId: billedUserId, reason: gate.reason, refusal: gate.refusal?.reason });
            return {
              success: false,
              agent: agentPath,
              error: `Not enough credits to consult this agent (${gate.refusal?.reason ?? gate.reason})`,
              refusal: gate.refusal ?? null,
              question,
              context,
              metadata: { processingTime: Date.now() - startTime, callDepth: callDepth + 1 },
            };
          }
          holdId = gate.holdId;
          settleWalletId = gate.walletId;
        }

        // 11. Process with target agent's configuration (ephemeral - no persistence)
        const usageOf = {
          keySource: askKeySource,
          // The consumer the turn's gate bound (a manual Run's presser), else the caller (review #2817 P2-3).
          userId: billedUserId,
          provider: resolvedProvider,
          model: resolvedModelName,
          source: 'page_agent' as const,
          conversationId: activeConversationId,
          pageId: agentId,
          // SPEND-7: attributed to the drive of the session the call runs in (its spend target's),
          // not the drive the agent page lives in; a call with no drive session names none.
          driveId: spendDriveId(askSpend) ?? undefined,
          walletId: settleWalletId,
          // WAL-6b: the hold records the turn's fallback origin; carried too for a hold-less settle.
          fallbackFromWalletId: spendFallbackFromWalletId(askSpend),
          // SPEND-10: a consultation inside an automation run is that automation's spend.
          automationRef: executionContext?.creditSpend?.automationRef,
          metadata: { feature: 'ask_agent', agentCallDepth: callDepth + 1 },
        };
        const rounds: LanguageModelUsage[] = [];
        const thinkingGuard = createThinkingGuard();
        let response: Awaited<ReturnType<typeof generateText>>;
        try {
          response = Object.keys(allAgentTools).length > 0
            ? await generateText({
                model,
                system: systemPrompt,
                messages: agentModelMessages,
                tools: { ...allAgentTools, ...finishTool } as Parameters<typeof generateText>[0]['tools'],
                experimental_context: nestedContext,
                stopWhen: [finishWithReply(FINISH_TOOL_NAME), stepCountIs(20)],
                // Per-step cap: history is prepared once, but this loop runs many model
                // calls, so one run's oversized tool payloads would otherwise accumulate
                // for its whole duration (#2461 — see cap-step-tool-payloads.ts).
                prepareStep: ({ messages: stepMessages, steps, model: stepModel }) => ({
                  messages: thinkingGuard(capStepToolPayloads(stepMessages), stepModel),
                  // After a silent finish call, force one text-only reply step (see final-reply.ts).
                  ...forceReplyStep(steps, FINISH_TOOL_NAME),
                }),
                maxRetries: 3,
                onStepFinish: ({ toolCalls, usage }) => {
                  rounds.push(usage);
                  if (toolCalls?.length > 0) {
                    loggers.ai.debug('Sub-agent tool execution:', {
                      agentId,
                      toolCalls: toolCalls.map(tc => tc.toolName),
                    });
                  }
                },
              })
            : await generateText({
                model,
                system: systemPrompt,
                messages: agentModelMessages,
                experimental_context: nestedContext,
                maxRetries: 3,
              });
        } catch (error) {
          // Nothing reached the settle: free the reservation now rather than at its TTL.
          if (holdId) await releaseHold(holdId);
          await recordFailedOwnKeyCall({ call: usageOf, rounds, failed: { error } });
          throw error;
        }

        // Fire-and-forget compaction: after() is unavailable inside tool execution,
        // so we launch directly — the parent stream is still open but this is safe
        // as a detached promise (no response coupling).
        // runCompaction gates and reserves on the caller's spend target before its own model
        // call, and skips (persisting nothing) when that source cannot cover it.
        // Nor is one written from a history with parts left out: it would keep them out for every later model.
        if (prepared.pendingCompaction && !chat.withheld && !prepared.summaryWithheld) {
          void runCompaction({
            ...prepared.pendingCompaction,
            billedUserId: executionContext?.creditSpend?.userId,
            automationRef: executionContext?.creditSpend?.automationRef,
            contentDriveIds: [targetAgent.driveId, ...contextDriveIds],
          });
        }

        // Settle the sub-agent run on its own hold. totalUsage meters every tool-loop round-trip
        // (up to stepCountIs(20)), against the resolved model name so the cost is real. Awaited
        // so the charge is durable if the tool returns into a serverless freeze. The hold names
        // the wallet the CALLER's turn resolved (SPEND-7: an agent's spend belongs to the session
        // it runs in, not the drive the agent lives in); a flat-rate provider takes no hold and
        // settles nothing.
        await AIMonitoring.trackUsage({
          ...usageOf,
          inputTokens: response.totalUsage?.inputTokens,
          outputTokens: response.totalUsage?.outputTokens,
          totalTokens: response.totalUsage?.totalTokens,
          holdId,
          success: true,
        });

        // 12. Extract response text with error checking
        // Collect text from all steps — response.text only returns the final step,
        // which may be empty if the model's last action was calling the finish tool
        const agentResponse = response.steps?.map(s => s.text).filter(Boolean).join('') || '';

        // Check for tool execution errors
        const toolErrors = response.steps?.flatMap(step =>
          step.content?.filter(part => part.type === 'tool-error') || []
        ) || [];

        if (toolErrors.length > 0) {
          loggers.ai.warn('Sub-agent tool execution errors:', {
            agentId,
            errors: toolErrors,
          });
        }

        // 13. Save assistant's response to database
        const assistantMessageId = createId();
        // With its tool calls: the sub-agent's record must show what it did, not only what it said.
        const persistedRun = buildAssistantPersistencePayloadFromSteps(assistantMessageId, response.steps);
        await messageRepository.savePageMessage({
          messageId: assistantMessageId,
          pageId: agentId,
          conversationId: activeConversationId,
          userId: null, // Assistant message, not from a user
          role: 'assistant',
          content: agentResponse,
          sourceAgentId: null, // Assistant responses are native to this agent, not forwarded
          toolCalls: persistedRun.toolCalls,
          toolResults: persistedRun.toolResults,
          uiMessage: persistedRun.uiMessage,
          mentionNotify: {
            driveId: targetAgent.driveId,
            triggeredByUserId: userId,
            mentionerName: targetAgent.title,
          },
        });

        loggers.ai.debug('Saved ask_agent conversation:', {
          conversationId: activeConversationId,
          agentId,
          questionLength: question.length,
          responseLength: agentResponse.length,
          isNewConversation: !conversationId
        });

        // 14. Log successful interaction
        await logAgentInteraction({
          requestingUserId: userId,
          requestingAgent: executionContext?.locationContext?.currentPage?.id,
          targetAgent: agentId,
          question,
          success: true
        });
        
        // 15. Return structured response
        const processingTime = Date.now() - startTime;

        return {
          success: true,
          agent: targetAgent.title,
          agentPath: agentPath,
          question: question,
          response: agentResponse,
          context: context,
          conversationId: activeConversationId, // Return conversationId for continuation
          metadata: {
            agentId: targetAgent.id,
            processingTime,
            persistent: true, // Indicate this conversation is persistent
            isNewConversation: !conversationId, // Flag if this started a new conversation
            callDepth: callDepth + 1,
            // Use display names from AI_PROVIDERS config
            provider: targetAgent.aiProvider
              ? (AI_PROVIDERS[targetAgent.aiProvider as keyof typeof AI_PROVIDERS]?.name || targetAgent.aiProvider)
              : AI_PROVIDERS[DEFAULT_PROVIDER as keyof typeof AI_PROVIDERS].name,
            model: getModelDisplayName(
              targetAgent.aiProvider || DEFAULT_PROVIDER,
              targetAgent.aiModel || DEFAULT_MODEL,
            ),
            toolsEnabled: (targetAgent.enabledTools as string[] | null)?.length || 0,
            toolCalls: response.steps?.flatMap(step => step.toolCalls || []).length || 0,
            steps: response.steps?.length || 1
          }
        };
        
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        
        // Log failed interaction
        await logAgentInteraction({
          requestingUserId: userId,
          requestingAgent: executionContext?.locationContext?.currentPage?.id,
          targetAgent: agentId,
          question,
          success: false,
          error: errorMessage
        });
        
        loggers.ai.error('Agent consultation failed:', {
          agentPath,
          agentId,
          error: errorMessage,
          userId,
          processingTime: Date.now() - startTime
        });
        
        // Return error response instead of throwing to allow graceful degradation
        return {
          success: false,
          agent: agentPath,
          error: `Failed to consult agent: ${errorMessage}`,
          question: question,
          context: context,
          metadata: {
            processingTime: Date.now() - startTime,
            callDepth: callDepth + 1
          }
        };
      }
}