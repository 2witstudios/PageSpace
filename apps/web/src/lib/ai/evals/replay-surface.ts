/**
 * The replay surface: what one agent turn sends to the model, rebuilt with no
 * database, no HTTP server and no side effects.
 *
 * The replay A/B harness (`apps/web/ai-evals/harness`) runs this file inside a
 * checkout of each git ref it compares, so a ref is measured with ITS OWN
 * prompt assembly, tool registry, tool schemas, skill bodies and exposure
 * rules. It composes the same pure builders `page-chat-turn.ts` and
 * `global-chat-turn.ts` call, in the same order:
 *
 *   registry → presentation/read-only filters → allowlist → sandbox switch →
 *   runtime toggles → exposure mode (tool_search / execute_tool) → finish,
 *   notify_user, ask_user → system prompt → history prep → volatile context.
 *
 * Every tool's `execute` is replaced by the caller's hermetic executor, so the
 * model sees real schemas and real validation errors (execute_tool and the AI
 * SDK both validate against the ref's zod schemas) but nothing touches a
 * database, a sandbox or the network. tool_search and execute_tool keep their
 * real implementations: they are pure over the registry. load_skill resolves
 * built-in skill bodies for real (pure); user commands go to the executor.
 *
 * `surface: 'imago'` is the owner's own Imago: the Global Assistant's surface with
 * Imago's persona, the composer toggles and the payer's sandbox tier applied as
 * `selectAssistantTools` applies them, and the no-location block naming Home.
 *
 * What is NOT reproduced, because it lives in the database at turn time:
 * personalization, agent memory, page tree, drive prompt, active plan, the
 * user command catalog, location and environment prompts. The harness reports
 * these as known gaps; they are identical across the refs it compares.
 *
 * CONTRACT FOR OTHER LANES: a change to what reaches the model (a router that
 * injects skills, a removed catalog, a new tool gate) must update this file in
 * the same PR, so the A/B harness measures it. Its test pins it to the
 * pipeline's builders.
 */

import type { ModelMessage, Tool, ToolSet, UIMessage } from 'ai';
import { buildPageSpaceTools } from '../core/ai-tools';
import { filterToolsForPresentation } from '../core/presentation-policy';
import {
  filterToolsForAgentAllowlist,
  filterToolsForImageGen,
  filterToolsForReadOnly,
  filterToolsForSandboxEnablement,
  filterToolsForSandboxTier,
  filterToolsForWebSearch,
} from '../core/tool-filtering';
import { applyToolExposureMode, ALWAYS_UPFRONT_TOOLS } from '../tools/tool-exposure';
import { buildBuiltinSkillCatalog, listEligibleSkills } from '../core/skill-catalog';
import {
  appendTurnContextToLastUserMessage,
  buildAgentSystemPrompt,
  buildVolatileTurnContext,
} from '../core/prompt-assembly';
import { buildNonCoreToolNamesPrompt } from '../core/system-prompt';
import { CORE_TOOL_NAMES } from '../core/stub-tools';
import { buildLocationTurnPrompt } from '../core/location-prompt';
import { buildAgentMemorySection } from '../core/agent-memory';
import { getBuiltinAgent } from '@pagespace/lib/agents/builtin-agents';
import { buildTimestampSystemPrompt } from '../core/timestamp-utils';
import { finishModelRequest, prepareHistoryForModel } from '../core/context-assembly';
import { resolveProviderModel } from '../core/ai-providers-config';
import { resolveBuiltinInjection } from '../core/command-resolver';
import { buildCommandPromptSection, buildSkillLoadResult } from '../core/command-processor';
import { finishTool, FINISH_TOOL_NAME } from '../tools/finish-tool';
import { notifyUserTools } from '../tools/notify-user-tools';
import { askUserTools, ASK_USER_TOOL_NAME } from '../tools/ask-user-tools';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

export type ReplayToolExposureMode = 'upfront' | 'search';

/** The agent as configured when the turn ran. */
export interface ReplayAgentConfig {
  surface: 'page' | 'global' | 'imago';
  title: string;
  /** The owner's own prompt (a blank slate when set). null = PageSpace's default persona. */
  systemPrompt: string | null;
  /** The stored allowlist. null = unconfigured (every registered tool). */
  enabledTools: string[] | null;
  toolExposureMode: ReplayToolExposureMode;
  /** On 'imago', whether the payer may run code (false = a Free account). */
  sandboxEnabled: boolean;
  /** The composer's web-search toggle for this turn. */
  webSearchEnabled: boolean;
  /** As stored on the agent; null/'default' resolve to the platform default. */
  provider: string | null;
  model: string | null;
  /**
   * Built-in skills injected into this turn exactly as if the user had invoked
   * `/<trigger>` (the command-prompt slot of the volatile turn context), to
   * measure a skill's value apart from whether the agent finds it. Absent in
   * replays: those leave skill pickup to the agent, as production does today.
   */
  preloadSkills?: string[];
  /** Imago only: the turn is in the person's first conversation, before onboarding is finished. */
  firstConversation?: boolean;
}

export interface HermeticCall {
  toolName: string;
  input: unknown;
}

/** Stands in for every tool's side effects. Must never perform real I/O. */
export type HermeticExecutor = (call: HermeticCall) => unknown | Promise<unknown>;

export interface ReplaySurfaceInput {
  agent: ReplayAgentConfig;
  /** The conversation up to and including the user message being replayed. */
  history: UIMessage[];
  /** When that user message was sent (epoch ms) — the timestamp the model saw. */
  now: number;
  timezone: string | null;
  /** The CODE_EXECUTION_ENABLED kill switch the replay assumes (cloud: on). */
  codeExecutionEnabled: boolean;
  execute: HermeticExecutor;
}

export interface ReplaySurface {
  system: string;
  /** Model messages with the volatile turn context already on the last user message. */
  messages: ModelMessage[];
  tools: ToolSet;
  /** Pre-exposure tool names (what the capability sections were gated on). */
  allowedToolNames: string[];
  /** The provider/model pair this ref's resolver picks for the agent's stored config. */
  provider: string;
  model: string;
  finishToolName: string;
  pauseToolNames: string[];
  /** Passed to execute_tool as `experimental_context`. */
  experimentalContext: { enabledTools?: string[] | null; userId: string; timezone: string | null };
}

const REPLAY_USER_ID = 'replay-user';
/** The Home drive an 'imago' scenario's fixtures should use. */
export const REPLAY_HOME_DRIVE_ID = 'drive_home';
const REPLAY_ACTOR = { kind: 'user', userId: REPLAY_USER_ID } as unknown as AccessActor;

/**
 * The load_skill stand-in: a built-in skill resolves to its real body through
 * the same resolver the tool uses (pure for skills); anything else is a user
 * command, which lives in the database, so it goes to the executor.
 */
/** The /skill injection for each preloaded skill; one that does not resolve fails the job. */
async function preloadedSkillsPrompt(triggers: readonly string[]): Promise<string> {
  const plans = await Promise.all(triggers.map((t) => resolveBuiltinInjection(t, REPLAY_ACTOR, { driveId: null })));
  const missing = plans.flatMap((p, i) => (p.kind === 'skip' ? [triggers[i]] : []));
  if (missing.length > 0) throw new Error(`Cannot preload ${missing.join(', ')}: no such built-in skill on this ref`);
  return buildCommandPromptSection(plans);
}

async function hermeticLoadSkill(input: unknown, execute: HermeticExecutor): Promise<unknown> {
  const name = typeof input === 'object' && input !== null ? (input as { name?: unknown }).name : undefined;
  if (typeof name === 'string') {
    const plan = await resolveBuiltinInjection(name, REPLAY_ACTOR, { driveId: null });
    if (plan.kind === 'inject' && plan.injection.dynamicContent) return buildSkillLoadResult(plan.injection);
  }
  return execute({ toolName: 'load_skill', input });
}

/** Every tool with an `execute` gets the hermetic one; schemas and descriptions are untouched. */
export function makeHermetic(tools: ToolSet, execute: HermeticExecutor): ToolSet {
  const wrapped: Record<string, Tool> = {};
  for (const [name, tool] of Object.entries(tools)) {
    if (!tool.execute) {
      wrapped[name] = tool;
      continue;
    }
    wrapped[name] = {
      ...tool,
      execute: async (input: unknown) =>
        name === 'load_skill' ? hermeticLoadSkill(input, execute) : execute({ toolName: name, input }),
    } as Tool;
  }
  return wrapped;
}

function resolveModel(agent: ReplayAgentConfig): { provider: string; model: string } {
  const provider = agent.provider && agent.provider !== 'default' ? agent.provider : null;
  const model = agent.model && agent.model !== 'default' ? agent.model : null;
  return resolveProviderModel(provider, model);
}

async function prepareMessages(history: UIMessage[], tools: ToolSet, system: string, model: { provider: string; model: string }) {
  // `user: null` makes compaction a passthrough (it would otherwise read state
  // from the database) — the audit's conversations are short enough that
  // production would not have compacted most of them either.
  const prepared = await prepareHistoryForModel({
    history,
    conversationId: 'replay',
    source: 'page',
    model: model.model,
    provider: model.provider,
    systemPrompt: system,
    tools: tools as Record<string, unknown>,
    user: null,
  } as Parameters<typeof prepareHistoryForModel>[0]);
  const { modelMessages } = await finishModelRequest({ prepared, tools });
  return modelMessages;
}

export async function renderReplaySurface(input: ReplaySurfaceInput): Promise<ReplaySurface> {
  const { agent, codeExecutionEnabled } = input;
  const registry = makeHermetic(buildPageSpaceTools({ codeExecutionEnabled }), input.execute);
  const base = filterToolsForReadOnly(filterToolsForPresentation(registry, { grid: null }), false) as ToolSet;
  const model = resolveModel(agent);

  let tools: ToolSet;
  let allowedToolNames: string[];
  let system: string;

  if (agent.surface !== 'page') {
    const isImago = agent.surface === 'imago';
    const assistantTools = isImago
      ? filterToolsForImageGen(
          filterToolsForWebSearch(filterToolsForSandboxTier(base, agent.sandboxEnabled), agent.webSearchEnabled),
          false,
        )
      : base;
    allowedToolNames = Object.keys(assistantTools);
    const exposure = applyToolExposureMode(assistantTools as ToolSet, 'search', ALWAYS_UPFRONT_TOOLS, listEligibleSkills(allowedToolNames));
    tools = exposure.tools;
    system = buildAgentSystemPrompt({
      surface: 'global',
      readOnly: false,
      codeExecutionEnabled,
      personalization: null,
      allowedToolNames,
      skillCatalog: buildBuiltinSkillCatalog(allowedToolNames),
      activePlan: '',
      pageTree: '',
      conversationType: isImago ? 'page' : 'global',
      conversationContextId: isImago ? 'agent_imago' : null,
      includeAskUser: true,
      drivePromptSection: '',
      agentAwareness: '',
      nonCoreToolNames: buildNonCoreToolNamesPrompt(
        allowedToolNames.filter((name) => !CORE_TOOL_NAMES.has(name) && !ALWAYS_UPFRONT_TOOLS.has(name)),
      ),
      ...(isImago && { persona: getBuiltinAgent('imago').systemPrompt, agentMemory: buildAgentMemorySection('') }),
    });
  } else {
    const { web_search: webSearch, generate_image: _imageGen, ...withoutToggles } = base as Record<string, Tool>;
    let filtered = filterToolsForAgentAllowlist(withoutToggles, agent.enabledTools) as ToolSet;
    filtered = filterToolsForSandboxEnablement(filtered, agent.sandboxEnabled) as ToolSet;
    if (agent.webSearchEnabled && webSearch) filtered = { ...filtered, web_search: webSearch };
    allowedToolNames = Object.keys(filtered);
    const exposure = applyToolExposureMode(filtered, agent.toolExposureMode, ALWAYS_UPFRONT_TOOLS, listEligibleSkills(allowedToolNames));
    tools = exposure.tools;
    system = buildAgentSystemPrompt({
      surface: 'page',
      readOnly: false,
      codeExecutionEnabled,
      personalization: null,
      allowedToolNames: [...allowedToolNames, ASK_USER_TOOL_NAME],
      skillCatalog: buildBuiltinSkillCatalog(allowedToolNames),
      activePlan: '',
      pageTree: '',
      customSystemPrompt: agent.systemPrompt,
      drivePromptPrefix: '',
      memberDriveContextPrefix: '',
      agentMemory: '',
      toolDiscovery: exposure.toolDiscoveryPrompt,
    });
  }

  // Imported here, not above: this file is copied into refs older than the prompt.
  const firstConversationPrompt = agent.surface === 'imago' && agent.firstConversation
    ? (await import('../core/first-conversation-prompt')).buildFirstConversationPrompt({
        homeDriveId: REPLAY_HOME_DRIVE_ID,
        availableTools: allowedToolNames,
      })
    : undefined;
  tools = {
    ...tools,
    // finish has no side effects; its real execute is what the loop sees.
    ...finishTool,
    ...makeHermetic(notifyUserTools as ToolSet, input.execute),
    ...askUserTools,
  } as ToolSet;
  allowedToolNames = [...allowedToolNames, ASK_USER_TOOL_NAME];

  const modelMessages = await prepareMessages(input.history, tools, system, model);
  const commandPrompt = await preloadedSkillsPrompt(agent.preloadSkills ?? []);
  const messages = appendTurnContextToLastUserMessage(
    modelMessages,
    buildVolatileTurnContext({
      timestampPrompt: buildTimestampSystemPrompt(input.timezone, input.now),
      ...(agent.surface === 'imago' && { locationPrompt: buildLocationTurnPrompt({ homeDriveId: REPLAY_HOME_DRIVE_ID }) }),
      firstConversationPrompt,
      mentionPrompt: '',
      commandPrompt,
      experience: { history: input.history, availableTools: allowedToolNames },
    } as Parameters<typeof buildVolatileTurnContext>[0]),
  );

  return {
    system,
    messages,
    tools,
    allowedToolNames,
    provider: model.provider,
    model: model.model,
    finishToolName: FINISH_TOOL_NAME,
    pauseToolNames: [ASK_USER_TOOL_NAME],
    experimentalContext: { enabledTools: agent.enabledTools, userId: REPLAY_USER_ID, timezone: input.timezone },
  };
}
