/**
 * The real wiring behind the voice plane's web-side work.
 *
 * `binding-loader.ts`, `transcript-persistence.ts` and `tool-dispatch.ts` all take
 * their dependencies as arguments so their decision trees are exercisable
 * without a database. This is the one module that binds those arguments to the
 * live repositories, the live permission predicate and the live tool registry —
 * so there is exactly one place where "the real thing" is chosen, shared by the
 * two routes that need it (the handshake, which seeds; and the bridge, which
 * dispatches and persists).
 */

import type { ToolSet } from 'ai';
import { createId } from '@paralleldrive/cuid2';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { canAccessConversation } from '@pagespace/lib/permissions/conversation-access';
import { canUserViewPage } from '@pagespace/lib/permissions/permissions';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import {
  messageRepository,
  type BeforeSaveHook,
} from '@/lib/repositories/message-repository';
import { isNewConversationId, ConversationHistoryDeletedError, ConversationOwnershipError } from '@/lib/repositories/conversation-id';
import { resolveOrCreateConversation } from '@/lib/repositories/resolve-or-create-conversation';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { conversations, MESSAGE_SOURCE_VOICE_UNHEARD } from '@pagespace/db/schema/conversations';
import { buildPageSpaceTools } from '@/lib/ai/core/ai-tools';
import { filterToolsForSandboxEnablement } from '@/lib/ai/core/tool-filtering';
import { getAgentMemoryContext, buildAgentMemorySection } from '@/lib/ai/core/agent-memory';
import { buildActivePlanPrompt, getActivePlan } from '@/lib/ai/core/plan-binding';
import { getUserPersonalization } from '@/lib/ai/core/personalization-utils';
import { convertGlobalAssistantMessageToUIMessage, readMessageText } from '@/lib/ai/core/message-utils';
import { historyForModel } from '@/lib/ai/core/drive-model-reach';
import { canPrincipalViewPage, type AuthResult } from '@/lib/auth';
import { findBuiltinAgentOwner, findOwnImagoHomeDriveId, loadImagoAgentContext } from '@/lib/ai/core/imago-agent-context';
import { filterAssistantTools } from '@/lib/ai/chat-pipeline/assistant-surface';
import { resolveSandboxToolEligibilityForConversation } from '@/lib/ai/core/sandbox-tool-eligibility';
import { pageReadableByModel } from '@/lib/ai/tools/actor-permissions';
import { REALTIME_MODEL_VENDOR, resolveRealtimeModel } from './session';
import { pageChatRefusal } from '@/lib/ai/core/page-chat-access';
import { selectPageAgentTools, type ComposerToolSwitches } from '@/lib/ai/core/page-agent-tools';
import { buildRealtimeToolExposure, type ToolAllowlist } from './tools';
import {
  agentSkillSettings,
  FULL_SKILL_ACCESS,
  type AgentSkillSettings,
} from '@pagespace/lib/commands/skill-access';

const NO_SKILLS: AgentSkillSettings = { enabledSkills: [], pinnedSkills: [] };
import { buildVoiceCallContext, type VoiceSystemContextDeps } from './system-context';
import type { BindingLoaderDeps, SeedConversation, AgentPage } from './binding-loader';
import type { VoiceAccessDeps } from './voice-access';
import type { VoiceSpendDeps } from './voice-spend';
import type {
  TranscriptPersistenceDeps,
  TranscriptConversation,
} from './transcript-persistence';
import type { RealtimeToolDispatchDeps } from './tool-dispatch';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { voiceBridgeActor } from './tool-dispatch';
import { pageForNewAssistantChat } from '@/lib/conversations/new-assistant-chat';
import { countCreated, countNotCreated, SERVICE_CALLER } from '@/lib/monitoring/conversation-use';

/**
 * The subset of a `conversations` row both consumers need. Narrowed here rather
 * than passing the whole row so neither module can quietly start depending on a
 * column it was not given.
 */
const narrow = (
  row: Awaited<ReturnType<typeof conversationRepository.getConversation>>,
): (SeedConversation & TranscriptConversation) | undefined =>
  row
    ? {
        id: row.id,
        userId: row.userId,
        isShared: row.isShared,
        type: row.type,
        contextId: row.contextId,
        agentPageId: row.agentPageId,
        isActive: row.isActive,
      }
    : undefined;

const loadConversation = async (conversationId: string) =>
  narrow(await conversationRepository.getConversation(conversationId));

/**
 * The agent page behind a page conversation.
 *
 * Selected column by column rather than by row: the caller needs the agent's
 * persona and its allowlist, and a `pages` row also carries content, encrypted
 * fields and everything else a page can hold.
 */
const loadAgentPage = async (pageId: string): Promise<AgentPage | undefined> => {
  const [row] = await db
    .select({
      id: pages.id,
      type: pages.type,
      title: pages.title,
      systemPrompt: pages.systemPrompt,
      enabledTools: pages.enabledTools,
      sandboxEnabled: pages.sandboxEnabled,
      enabledSkills: pages.enabledSkills,
      pinnedSkills: pages.pinnedSkills,
    })
    .from(pages)
    .where(eq(pages.id, pageId));
  return row
    ? {
        id: row.id,
        type: row.type,
        title: row.title,
        systemPrompt: row.systemPrompt,
        enabledTools: Array.isArray(row.enabledTools) ? (row.enabledTools as string[]) : null,
        sandboxEnabled: Boolean(row.sandboxEnabled),
        skills: agentSkillSettings(row),
      }
    : undefined;
};

/**
 * Re-decide "is this conversation still there?" INSIDE the write transaction,
 * holding the row.
 *
 * `persistVoiceTranscript` checks `isActive` before it writes, but a call is a
 * conversation held open for minutes: the window between that check and the
 * insert is not a few microseconds, it is however long the bridge hop takes,
 * and a user deleting the thread mid-call lands squarely in it. Without a hook
 * the repository's `beforeSave` defaults to allowing the write, so a spoken
 * turn would be persisted under a conversation no listing can reach.
 *
 * `FOR UPDATE` is what makes it a decision rather than a second guess — it
 * serialises against the delete, so the two cannot both believe they won. The
 * typed chat paths carry the same re-check for the same reason; theirs differ
 * in what they do about a MISSING row, because they can race their own eager
 * conversation creation. Voice cannot: every path reaching these two wrappers
 * has already loaded or created the row, so a row that is gone by now was
 * deleted, and refusing is the honest answer.
 */
export const activeConversationGuard =
  (conversationId: string): BeforeSaveHook =>
  async (tx) => {
    const [row] = await tx
      .select({ isActive: conversations.isActive })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .for('update')
      .limit(1);
    return row?.isActive === true;
  };

/** The model a call runs, as the tools judge it: what its opening instructions may carry answers to it too (POL-8). */
const voiceRun = () => ({ aiProvider: REALTIME_MODEL_VENDOR, aiModel: resolveRealtimeModel(process.env) });

/**
 * Whether a call may start with the earlier messages of this chat. They are replayed as text, which can repeat what a
 * tool call read: when the voice model may not be shown one of the chat's calls, as a typed turn judges them, none is
 * replayed. False when that cannot be read.
 */
export async function voiceMayReplay(conversationId: string): Promise<boolean> {
  try {
    const rows = await messageRepository.getMessagesByConversationId(conversationId);
    return !(await historyForModel(await Promise.all(rows.map(convertGlobalAssistantMessageToUIMessage)), voiceRun())).withheld;
  } catch (error) {
    loggers.ai.warn('A call starts without earlier messages: their model rules could not be read', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return false;
  }
}

/**
 * The live reads behind the call's system prompt.
 *
 * A FACTORY, taking the caller's auth principal, because the active-plan lookup
 * needs a principal-aware page check: a plan can be bound to a page in ANOTHER
 * drive, and a user-level check would leak that page's title and id to a token
 * that may not reach it. The typed surface makes the same distinction at
 * `page-chat-turn.ts`, for the same reason.
 */
export const voiceSystemContextDeps = (auth: AuthResult): VoiceSystemContextDeps => ({
  // Built per request, not at module load: `buildPageSpaceTools` branches on the
  // code-execution kill switch, so a module-level constant would pin whatever
  // the environment looked like at import time.
  buildTools: () => buildPageSpaceTools(),
  loadAgentMemory: async (pageId, userId) =>
    userId === auth.userId ? buildAgentMemorySection(await getAgentMemoryContext(pageId, actorFromAuth(auth))) : '',
  loadActivePlan: async (conversationId, userId) =>
    buildActivePlanPrompt(
      userId !== auth.userId ? null : await getActivePlan(conversationId, actorFromAuth(auth), (pageId) =>
        canPrincipalViewPage(auth, pageId).then((visible) => visible && pageReadableByModel(voiceRun(), pageId)),
      ),
    ),
  loadPersonalization: async (userId) => (userId === auth.userId ? getUserPersonalization(actorFromAuth(auth), { model: { provider: voiceRun().aiProvider, modelId: voiceRun().aiModel } }) : null),
  logger: loggers.ai,
});

/**
 * May the actor hear and speak in the conversation? The conversation's own rule and, for one created through the API,
 * their access to the agent it runs as: its owner may have lost that since.
 */
const canUseVoiceIn = async (actor: AccessActor, conversation: SeedConversation): Promise<boolean> =>
  (await canAccessConversation(actor, conversation))
  && (conversation.type !== 'client' || conversation.agentPageId === null || (await canUserViewPage(actor, conversation.agentPageId)));

/** A person's own Imago is not run by its page's sandbox switch, list or skill settings, in typing or in a call. */
const asImago = (agent: AgentPage): AgentPage => ({ ...agent, enabledTools: null, sandboxEnabled: true, skills: FULL_SKILL_ACCESS });

/** The tools of a message typed to the agent. Someone else's built-in agent has none, whoever runs it. */
const agentToolNames = async (auth: AuthResult, switches: ComposerToolSwitches, agent: AgentPage, conversationId: string): Promise<string[]> => {
  const homeDriveId = await findOwnImagoHomeDriveId(auth.userId, agent.id);
  if (homeDriveId !== null) {
    const actor = actorFromAuth(auth);
    return Object.keys(await filterAssistantTools({
      ...switches,
      actor,
      isAdmin: auth.role === 'admin',
      sandboxTierEligible: await resolveSandboxToolEligibilityForConversation(conversationId, { imagoHomeDriveId: homeDriveId }, actor),
      driveScoped: false,
      imagoPageId: agent.id,
      presentationHost: null,
    }));
  }
  if ((await findBuiltinAgentOwner(agent.id)) !== null) return [];
  return Object.keys(await selectPageAgentTools({
    registry: buildPageSpaceTools(),
    agent: { pageId: agent.id, enabledTools: agent.enabledTools, sandboxEnabled: agent.sandboxEnabled },
    switches,
    conversationId,
    actor: actorFromAuth(auth),
    isAdmin: auth.role === 'admin',
    driveScoped: false,
    // The tools that show a page on screen answer the client that sent the message; a call has none.
    presentationHost: null,
  }));
};

export const voiceBindingDeps = (auth: AuthResult, switches: ComposerToolSwitches): BindingLoaderDeps => ({
  loadConversation,
  canAccess: (userId, conversation) =>
    userId === auth.userId ? canUseVoiceIn(actorFromAuth(auth), conversation) : Promise.resolve(false),
  // Streaming placeholders stay excluded (the default): an empty mid-flight row
  // is not a turn, and `buildRealtimeSeed` would drop it anyway.
  //
  // THE TEXT IS READ OUT OF THE COLUMN, NOT TAKEN FROM IT. `messages.content`
  // holds structured JSON for any row saved with parts — which is every typed
  // assistant turn — so handing the raw column to the seed replays
  // `{"textParts":["Here they are."],…}` at the model as though someone had
  // said it, and spends a 4k-token seed budget doing so. `readMessageText`
  // returns the words. A row with no text parts (a voice tool call, which
  // renders from its parts) yields '', and the seed drops it — correctly, since
  // nothing was said.
  loadMessages: async (conversationId) =>
    (await messageRepository.getMessagesByConversationId(conversationId)).map((row) => ({
      ...row,
      content: readMessageText(row.content),
    })),
  loadAgentPage: async (pageId) => {
    const agent = await loadAgentPage(pageId);
    return agent && (await findOwnImagoHomeDriveId(auth.userId, pageId)) !== null ? asImago(agent) : agent;
  },
  agentToolNames: (agent, conversationId) => agentToolNames(auth, switches, agent, conversationId),
  buildCallContext: (request) =>
    buildVoiceCallContext(voiceSystemContextDeps(auth), { ...request, readOnly: switches.readOnly }),
  logger: loggers.ai,
});

export const voiceAccessDeps = (auth: AuthResult): VoiceAccessDeps => ({
  loadConversation,
  canAccess: (userId, conversation) =>
    userId === auth.userId ? canAccessConversation(actorFromAuth(auth), conversation) : Promise.resolve(false),
  loadPage: loadAgentPage,
  chatRefusal: (pageId) => pageChatRefusal(auth, pageId),
});

/** Where a call spends (SPEND-1): the conversation read and the caller's own page check. */
export const voiceSpendDeps = (auth: AuthResult): VoiceSpendDeps => ({
  loadConversation,
  canAccess: (userId, conversation) =>
    userId === auth.userId ? canAccessConversation(actorFromAuth(auth), conversation) : Promise.resolve(false),
  loadPage: async (pageId) => {
    const [row] = await db
      .select({ id: pages.id, type: pages.type, driveId: pages.driveId })
      .from(pages)
      .where(eq(pages.id, pageId));
    return row;
  },
  canViewPage: (pageId) => canPrincipalViewPage(auth, pageId),
});

export const voiceTranscriptDeps: TranscriptPersistenceDeps = {
  loadConversation,
  createConversation: async (userId, conversationId) => {
    try {
      const pageId = isNewConversationId(conversationId) ? await pageForNewAssistantChat(userId, 'voice') : null;
      if (pageId !== null) {
        const outcome = await conversationRepository.createConversation(conversationId, userId, pageId);
        // Two first turns can meet here: the one that comes second finds the row the other made.
        const conversation = outcome === 'message_owner_conflict' ? undefined : await loadConversation(conversationId);
        return conversation?.userId === userId ? { conversation, made: outcome === 'created' } : undefined;
      }
      const { conversation, isNew } = await resolveOrCreateConversation(userId, conversationId);
      if (isNew) countCreated('voice', SERVICE_CALLER);
      const row = narrow(conversation);
      return row && { conversation: row, made: isNew };
    } catch (error) {
      countNotCreated('voice', SERVICE_CALLER);
      // Both are refusals with a name on them, not crashes: an id belonging to
      // someone else, and an id whose thread was deleted from history. Either
      // way the turn has nowhere to go, and the caller reports that.
      if (
        error instanceof ConversationOwnershipError ||
        error instanceof ConversationHistoryDeletedError
      ) {
        return undefined;
      }
      throw error;
    }
  },
  // The bridge hop's actor carries the call's ceremony evidence (see voiceBridgeActor).
  canAccess: (userId, conversation, authentication) => canUseVoiceIn(voiceBridgeActor(userId, authentication), conversation),
  saveGlobalMessage: (args) =>
    messageRepository.saveGlobalMessage({
      ...args,
      beforeSave: activeConversationGuard(args.conversationId),
    }),
  savePageMessage: (args) =>
    messageRepository.savePageMessage({
      ...args,
      beforeSave: activeConversationGuard(args.conversationId),
    }),
  hasUnheardNote: (conversationId) => messageRepository.hasMessageFrom(conversationId, MESSAGE_SOURCE_VOICE_UNHEARD),
  newMessageId: () => createId(),
  logger: loggers.ai,
};

/**
 * The executable tool set, built the SAME way the session's advertised
 * definitions were (`buildRealtimeToolSet`), from the same registry factory and
 * — critically — under the same agent allowlist.
 *
 * The allowlist is a PARAMETER because the advertised set and the executable
 * set are built in different processes on different requests: the definitions
 * are built once at handshake and ride the attach payload, while this runs per
 * tool call on the bridge. Building this one unrestricted would mean the model
 * is offered the agent's allowed tools and permitted to run any of them, which
 * is the wider of the two lists winning.
 *
 * Built per request rather than at module load, for the reason `tools.ts`
 * gives: `buildPageSpaceTools` has env-dependent branches (the code-execution
 * kill switch), so freezing its result into a module-level constant would pin
 * whatever the environment looked like at import time.
 */
/**
 * The EXECUTABLE tool set for one bridge hop.
 *
 * The allowlist alone is not the agent's tool configuration — the per-agent
 * sandbox switch is part of it, and this is the set `execute_tool` dispatches
 * from and `tool_search` searches. Filtering only what the SESSION advertises
 * (`system-context.ts`) would have left a switched-off agent's sandbox tools
 * discoverable by `tool_search` and runnable through `execute_tool`, which is
 * half a gate (issue #2460).
 *
 * The switch is READ HERE rather than carried on the bridge payload. It could
 * have travelled beside `enabledTools`, but that is a versioned wire contract
 * between two separately-deployed services: a required field breaks every tool
 * call in the window where old realtime echoes a payload that lacks it, and an
 * optional one leaves the gate open for exactly that window. One indexed read
 * of the agent's own row has neither problem and cannot be stale. A call with
 * NO bound agent is not gated at all — there is no agent whose switch it would
 * be — mirroring the exposure side and the global text path.
 */
export const voiceToolDispatchDeps = async (
  assistant: { agentPageId: string; enabledTools: readonly string[] | null } | undefined,
  userId: string,
): Promise<RealtimeToolDispatchDeps> => {
  const allowlist: ToolAllowlist = assistant?.enabledTools ?? null;
  // Fail CLOSED on a page that cannot be read: an agent whose row is gone is
  // not an agent whose sandbox access we can vouch for.
  const [page, imago] = assistant
    ? await Promise.all([loadAgentPage(assistant.agentPageId), loadImagoAgentContext({ userId, agentPageId: assistant.agentPageId })])
    : [undefined, null];
  const agent = page && imago ? asImago(page) : page;
  const sandboxEnabled = assistant ? (agent?.sandboxEnabled ?? false) : true;
  // Skills fail closed the same way: an unreadable agent may load none.
  const skills = assistant ? (agent?.skills ?? NO_SKILLS) : FULL_SKILL_ACCESS;
  const exposure = buildRealtimeToolExposure(
    filterToolsForSandboxEnablement(buildPageSpaceTools(), sandboxEnabled) as ToolSet,
    allowlist,
    skills,
  );
  return {
    tools: exposure.tools,
    ...(imago ? { isOwnerImago: true, excludedDriveIds: imago.excludedDriveIds } : {}),
    ...(assistant
      ? { skillAccess: { settings: skills, availableTools: exposure.allowedToolNames } }
      : {}),
    logger: loggers.ai,
  };
};
