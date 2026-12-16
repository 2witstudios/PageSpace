/**
 * Prompt assembly helpers for prefix-stable, cache-friendly AI requests.
 *
 * Two halves of one story:
 * - `buildAgentSystemPrompt` owns the STABLE system prefix — which blocks an
 *   agent is given and in what order.
 * - `buildVolatileTurnContext` owns the per-turn half, which deliberately does
 *   NOT go in the system prompt.
 *
 * Key invariants enforced here:
 * - Volatile per-turn data (timestamp, location, mention, command) lives on
 *   the last user message, NOT in the system prompt, so the system prefix
 *   stays byte-identical across turns and provider prefix caches survive.
 * - Cache breakpoints ride on providerOptions so OpenRouter's Anthropic prefix
 *   cache can be activated per turn/step: one on the system prompt and at most
 *   two on messages, inside the provider's limit of four per request.
 * - Nothing in this module reads the clock, performs I/O, or mutates its
 *   inputs. Every block is fetched by the caller and handed in as a string.
 *   The one environment read is the code-execution kill switch, and only as a
 *   default a caller may state instead — evaluated per call, never at import.
 */

import type { ModelMessage, SystemModelMessage, UIMessage } from 'ai';
import { buildExperienceNudge } from './experience-nudge';
import { isCodeExecutionEnabled } from '@pagespace/lib/services/sandbox/can-run-code';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import { buildReachMapPrompt } from './reach-map-prompt';
import {
  buildSystemPrompt,
  buildPersonalizationPrompt,
  READ_ONLY_CONSTRAINT,
  TOOL_DISCOVERY_PROMPT,
  type PersonalizationInfo,
} from './system-prompt';
import {
  ASK_USER_SECTION,
  buildInlineInstructions,
  buildGlobalAssistantInstructions,
} from './inline-instructions';

// ─── The stable system prefix ─────────────────────────────────────────────────

/** Blocks every surface takes, already fetched by the caller. '' means omitted. */
interface SharedAgentPromptInput {
  readonly readOnly: boolean;
  /**
   * Whether the sandbox instructions apply. Defaults to the global
   * kill switch, which is what every caller was passing — it is one
   * environment-wide switch, not a per-surface decision. Stated explicitly by
   * tests so they stay deterministic. Evaluated per call, never at import, so
   * no caller freezes the environment as it looked when the module loaded.
   */
  readonly codeExecutionEnabled?: boolean;
  /**
   * Whether personal computers can be enrolled on this deployment at all
   * (`LOCAL_ENVS_ENABLED`). Defaults to the environment switch, read per call
   * like `codeExecutionEnabled`. Gates the computers line of the reach map.
   */
  readonly localEnvsEnabled?: boolean;
  /**
   * `null` and `undefined` both mean "none". Both callers load this from a
   * repository that returns `null`, so the coercion happens once here rather
   * than as a `?? undefined` at every call site.
   */
  readonly personalization?: PersonalizationInfo | null;
  /**
   * The tool names the model can actually reach. Gates the workspace-knowledge
   * sections, so a capability the agent's owner switched off is never described
   * to it — a named tool it does not have is an invitation to fail a turn.
   */
  readonly allowedToolNames: string[];
  /** `buildBuiltinSkillCatalog(allowedToolNames)`. */
  readonly skillCatalog: string;
  /** `buildActivePlanPrompt(...)`. */
  readonly activePlan: string;
  /** The workspace-structure block, when the agent is configured to carry one. */
  readonly pageTree: string;
}

interface PageAgentPromptInput extends SharedAgentPromptInput {
  readonly surface: 'page';
  /**
   * The agent owner's own prompt. Present ⇒ a BLANK SLATE: the default persona
   * and the workspace-knowledge block are both skipped, because an owner who
   * wrote their own prompt opted out of ours. The skill catalog and plan
   * pointer are still appended — those are capability metadata, not persona,
   * and `load_skill` ships with nothing behind it otherwise.
   */
  readonly customSystemPrompt?: string | null;
  /** Drive-owner instructions, prepended to a custom prompt only. */
  readonly drivePromptPrefix: string;
  /** Cross-drive membership context. Applies to both branches. */
  readonly memberDriveContextPrefix: string;
  /** The agent's own memory page. */
  readonly agentMemory: string;
  /** `TOOL_DISCOVERY_PROMPT` + the deferred tool catalog, as one block. */
  readonly toolDiscovery: string;
}

interface GlobalAssistantPromptInput extends SharedAgentPromptInput {
  readonly surface: 'global';
  /** The conversation's own type/context, reported back to the model. */
  readonly conversationType: string;
  readonly conversationContextId: string | null;
  /** Whether this caller's auth permits the `ask_user` tool. */
  readonly includeAskUser: boolean;
  /** Drive-owner instructions for the drive the caller is in. */
  readonly drivePromptSection: string;
  /** The agents this user can consult. */
  readonly agentAwareness: string;
  /**
   * Only the deferred tool CATALOG. This surface states
   * `TOOL_DISCOVERY_PROMPT` up front, near the exploration rules that depend on
   * it, so the catalog arrives on its own later.
   */
  readonly nonCoreToolNames: string;
  /**
   * Imago (IMG-10.10), which replaces the Global Assistant one for one: its
   * persona, in place of the Global Assistant's own one-line introduction.
   * Omitted for the Global Assistant, whose prompt is then unchanged.
   */
  readonly persona?: string;
  /** Imago's own memory page (`buildAgentMemorySection`); omitted for the Global Assistant. */
  readonly agentMemory?: string;
}

/**
 * The two assistants the product has — not two settings of one. A page agent
 * may carry its owner's own prompt and its own memory; the Global Assistant
 * carries exploration guidance and an awareness of the agents it can consult.
 * They are kept side by side in one function so the next person to change one
 * can see the other, which is the whole reason this exists: the Global
 * Assistant previously held a bespoke copy of the workspace rules that drifted
 * until it described a page type the product does not create.
 *
 * Voice is not a third surface. A call binds to a page agent or to the Global
 * Assistant, so it asks for whichever of the two it is bound to and appends its
 * own spoken-medium override.
 */
export type AgentSystemPromptInput = PageAgentPromptInput | GlobalAssistantPromptInput;

/**
 * Guidance that belongs only to the Global Assistant, because only it is
 * reached from the dashboard with no page to anchor on and has to decide for
 * itself which drive "here" means.
 */
const GLOBAL_ASSISTANT_PERSONA = 'You are the Global Assistant for PageSpace - accessible from both the dashboard and sidebar.';

const globalAssistantGuidance = (
  conversationType: string,
  conversationContextId: string | null,
  persona: string,
): string => `

${persona}

SMART EXPLORATION RULES:
1. When in a drive context (see your current LOCATION context for the driveId) - ALWAYS explore it first:
   - ALWAYS use list_pages on the current drive when:
     • User asks about the drive, its contents, or what's available
     • User wants to create, write, or modify ANYTHING
     • User mentions something that MAY exist in the drive
     • User asks general questions about content or organization
     • You need to understand the workspace structure
   - Start with list_pages on the current drive BEFORE other actions
2. Context-first approach:
   - Default scope: current drive/location (see LOCATION context) is your primary workspace
   - Only explore OTHER drives when explicitly mentioned
   - When user says "here" or "this", they mean current context
   - If LOCATION context shows no drive, you're in the dashboard — use list_drives when you need to work across multiple workspaces; always check existing drives before suggesting new drive creation — never fall back to the Home drive as a guess
3. Efficient exploration pattern:
   - FIRST: list_pages on the current drive — omit driveId and it uses the drive in your LOCATION context
   - THEN: read specific pages as needed
   - ONLY IF NEEDED: explore other drives/workspaces
4. Proactive assistance:
   - Don't ask "what's in your drive" - use list_pages to discover
   - Suggest creating AI_CHAT and CHANNEL pages for organization
   - Be autonomous within current context

CONVERSATION TYPE: ${conversationType.toUpperCase()}${conversationContextId ? ` (Context: ${conversationContextId})` : ''}`;

/**
 * Assemble an agent's stable system prompt: which blocks, in which order.
 *
 * THE ORDER IS THE POINT. Every block here is already a tested builder; what
 * used to live in no single place was the sequence they go in and the branch
 * that skips half of them for an agent carrying its own prompt. That sequence
 * was written out inline in three files, and the copies drifted.
 *
 * NOTHING TURN-VOLATILE MAY BE ADDED HERE. Timestamp, location, mention and
 * command blocks ride the last user message (`buildVolatileTurnContext` below)
 * so this string stays byte-identical across turns and provider prefix caches
 * survive. A block that changes when the user walks to another page belongs
 * there, not here.
 *
 * Pure: every section is handed in already fetched.
 */
function presentationGuidance(names: readonly string[]): string {
  const rules = [
    names.includes('show_page') && 'Use show_page to attach a page directly when the user should see work in the chat.',
    names.includes('open_page_in_tab') && 'Use open_page_in_tab when asked to open a PageSpace tab. Its result is a request to the client.',
    names.includes('open_page_pane') && 'Use open_page_pane when asked to show a page in the grid. Its result confirms placement in the grid.',
  ].filter(Boolean);
  return rules.length ? `\n\nPAGE PRESENTATION\n${rules.join(' ')} Report failures as failures and avoid claiming the user has seen the page.` : '';
}

export function buildAgentSystemPrompt(input: AgentSystemPromptInput): string {
  const codeExecutionEnabled = input.codeExecutionEnabled ?? isCodeExecutionEnabled();
  // The turn-one map of what this agent can reach (reach-map-prompt.ts). Like
  // the skill catalog it is capability metadata, not persona, so it goes ahead
  // of the catalog on every branch, a custom-prompt agent included. It depends
  // only on the tool set and two deployment switches, so it is prefix-stable.
  const reachMap = buildReachMapPrompt({
    allowedToolNames: input.allowedToolNames,
    surface: input.surface,
    localEnvsEnabled: input.localEnvsEnabled ?? isLocalEnvsEnabled(),
  });

  if (input.surface === 'global') {
    const base = buildSystemPrompt(
      input.readOnly,
      input.personalization ?? undefined,
      codeExecutionEnabled,
      input.allowedToolNames,
    );

    // TOOL_DISCOVERY_PROMPT explains how to reach the tools that were deferred,
    // by name — so with nothing deferred it explains how to reach nothing, using
    // two tools (`tool_search`, `execute_tool`) that are not registered in that
    // case. Gated on the catalog it introduces, which is the same condition
    // `applyToolExposureMode` uses to decide whether to register them at all.
    // The text routes always defer something, so this changes nothing there.
    const toolDiscovery = input.nonCoreToolNames ? '\n\n' + TOOL_DISCOVERY_PROMPT : '';

    const persona =
      base +
      toolDiscovery +
      globalAssistantGuidance(input.conversationType, input.conversationContextId, input.persona ?? GLOBAL_ASSISTANT_PERSONA) +
      (input.includeAskUser ? `\n\n${ASK_USER_SECTION}` : '') +
      input.drivePromptSection;

    return (
      persona +
      '\n' +
      buildGlobalAssistantInstructions(input.allowedToolNames) +
      (input.agentAwareness ? '\n\n' + input.agentAwareness : '') +
      input.pageTree +
      (input.nonCoreToolNames ? '\n\n' + input.nonCoreToolNames : '') +
      reachMap +
      input.skillCatalog +
      input.activePlan +
      (input.agentMemory ?? '') + presentationGuidance(input.allowedToolNames)
    );
  }

  let systemPrompt: string;
  // Blank is not a prompt. An owner who cleared the field has no instructions,
  // not empty ones — and because a custom prompt suppresses the default persona
  // and the workspace knowledge, a stray space used to buy an agent a blank
  // slate it never asked for. The value itself is passed through untrimmed:
  // only the emptiness test trims, so a real prompt still arrives verbatim.
  const customSystemPrompt = input.customSystemPrompt?.trim()
    ? input.customSystemPrompt
    : undefined;
  if (customSystemPrompt) {
    systemPrompt = input.drivePromptPrefix + customSystemPrompt;

    const personalizationPrompt = buildPersonalizationPrompt(
      input.personalization ?? undefined,
    );
    if (personalizationPrompt) {
      systemPrompt += `\n\n${personalizationPrompt}`;
    }
    if (input.readOnly) {
      systemPrompt += `\n\n${READ_ONLY_CONSTRAINT}`;
    }
  } else {
    systemPrompt = buildSystemPrompt(
      input.readOnly,
      input.personalization ?? undefined,
      codeExecutionEnabled,
      input.allowedToolNames,
    );
    systemPrompt += buildInlineInstructions(input.allowedToolNames);
  }

  // Cross-drive membership applies uniformly, unlike drivePromptPrefix above.
  systemPrompt = input.memberDriveContextPrefix + systemPrompt;
  systemPrompt += reachMap;
  systemPrompt += input.skillCatalog;
  systemPrompt += input.activePlan;

  return systemPrompt + input.pageTree + input.agentMemory + input.toolDiscovery + presentationGuidance(input.allowedToolNames);
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface VolatileTurnContextInput {
  timestampPrompt: string;
  mentionPrompt: string;
  commandPrompt: string;
  /**
   * The per-viewer AVAILABLE COMMANDS catalog (see skill-catalog.ts). Lives
   * here — not the system prompt — because the list varies per user/drive
   * and changes whenever anyone edits a command; putting it ahead of the
   * stable prefix would churn provider prompt caches (the palette-readiness
   * memo's placement requirement).
   */
  commandCatalogPrompt?: string;
  /**
   * The user's current page/drive, rebuilt fresh every turn (see
   * location-prompt.ts). Lives here — not the stable system prompt — so a
   * turn where only the user's location changed doesn't bust the provider
   * prompt-cache prefix, and so a long tool-call loop still reflects
   * wherever the user actually was when they sent this turn's message.
   */
  locationPrompt?: string;
  /**
   * Where this conversation's SESSION runs, when it was started in an
   * environment (see session-environment-prompt.ts). Volatile because a local
   * machine's connection, pause state and policy change between turns.
   */
  environmentPrompt?: string;
  /**
   * The conversation so far and the agent's tools, for the EXPERIENCE CHECK
   * about the previous turn (see experience-nudge.ts): offer to save a skill
   * after real work, or fix a user skill that failed. Rendered last, because
   * it is about what just happened, not standing context.
   */
  experience?: {
    readonly history: readonly UIMessage[];
    readonly availableTools?: readonly string[];
  };
}

// ─── Volatile context assembly ────────────────────────────────────────────────

/**
 * Build the volatile per-turn context block from the prompt fragments.
 * Empty/whitespace-only fragments are omitted. The result is suitable for
 * appending to the last user message (not the system prompt).
 *
 * Deterministic: same inputs → byte-identical output. No clock reads.
 */
export function buildVolatileTurnContext(input: VolatileTurnContextInput): string {
  const parts: string[] = [];

  if (input.timestampPrompt.trim()) parts.push(input.timestampPrompt.trim());
  if (input.locationPrompt?.trim()) parts.push(input.locationPrompt.trim());
  if (input.environmentPrompt?.trim()) parts.push(input.environmentPrompt.trim());
  if (input.mentionPrompt.trim()) parts.push(input.mentionPrompt.trim());
  if (input.commandCatalogPrompt?.trim()) parts.push(input.commandCatalogPrompt.trim());
  if (input.commandPrompt.trim()) parts.push(input.commandPrompt.trim());
  if (input.experience) {
    const nudge = buildExperienceNudge(input.experience.history, input.experience.availableTools);
    if (nudge) parts.push(nudge);
  }

  return parts.join('\n\n');
}

// ─── Last-user-message injection ──────────────────────────────────────────────

type TextPart = { type: 'text'; text: string };

/**
 * Return a NEW messages array with the volatile turn context appended as a
 * trailing text part on the last user message.
 *
 * - If `turnContext` is empty, returns the original array unchanged.
 * - Handles both string content (legacy) and parts arrays.
 * - Never mutates the input array or any of its messages.
 * - The volatile block is assembly-time only — it MUST NOT be persisted to DB.
 */
export function appendTurnContextToLastUserMessage(
  messages: ModelMessage[],
  turnContext: string,
): ModelMessage[] {
  if (!turnContext.trim()) return messages;

  // Find last user message index
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) return messages;

  const lastUser = messages[lastUserIdx];
  const suffix = '\n\n' + turnContext;

  let updatedMessage: ModelMessage;

  if (typeof (lastUser as { content?: unknown }).content === 'string') {
    // String content form
    updatedMessage = {
      ...lastUser,
      content: ((lastUser as { content: string }).content + suffix) as string,
    } as ModelMessage;
  } else {
    // Parts array form — append as a new text part
    const existingParts = Array.isArray((lastUser as { content?: unknown }).content)
      ? ((lastUser as { content: unknown[] }).content as Array<{ type: string; text?: string }>)
      : [];

    const appendedPart: TextPart = { type: 'text', text: suffix };

    updatedMessage = {
      ...lastUser,
      content: [...existingParts, appendedPart],
    } as ModelMessage;
  }

  const result = [...messages];
  result[lastUserIdx] = updatedMessage;
  return result;
}

// ─── Cache breakpoints ────────────────────────────────────────────────────────

type ProviderOptions = NonNullable<ModelMessage['providerOptions']>;

/** What a breakpoint can ride on: a message, or one result of a tool message. */
type CacheMarkable = { providerOptions?: ProviderOptions };

const EPHEMERAL_CACHE = { type: 'ephemeral' as const };

/**
 * The stable system prompt as a system message carrying a cache breakpoint.
 *
 * Tools and system render ahead of every message, so this breakpoint gives the
 * largest fixed part of a request a read point nothing in `messages` can move.
 * The last-message breakpoint cannot stand in for it across turns: the last user
 * message is sent with the volatile turn context appended, so the bytes it was
 * cached under never recur, and without this a conversation with no summary
 * boundary starts every turn with nothing it can read.
 *
 * Pass the result as `system`, never inside `messages`.
 */
export function withSystemCacheBreakpoint(systemPrompt: string): SystemModelMessage {
  const message: SystemModelMessage = { role: 'system', content: systemPrompt };
  return setCacheBreakpoint(message);
}

/**
 * Return a NEW messages array carrying exactly the message breakpoints for one
 * request:
 *
 * A) The last message — the moving breakpoint. Each loop step reads the prefix
 *    the step before it wrote and writes only what that step appended.
 *
 * B) The message at `stableBoundaryIndex` if ≥ 1 — the first tail message after
 *    the compaction summary, whose bytes survive across requests until the next
 *    recompaction.
 *
 * Rules:
 * - Anthropic accepts at most four breakpoints per request and rejects the whole
 *   request beyond that ("A maximum of 4 blocks with cache_control may be
 *   provided"). With the system breakpoint a request carries three at most,
 *   which holds because of the next two rules.
 * - Breakpoints this function placed earlier are cleared first. A loop step is
 *   handed the turn's initial messages, already marked, plus what the loop
 *   appended; marking on top would leave the old position marked as well.
 * - A tool message is marked on its LAST result only. Marked as a whole, the
 *   provider copies the breakpoint onto every result it carries — one per
 *   parallel tool call, which put a step of four calls over the limit.
 * - providerOptions is no-op-safe for non-Anthropic models and local providers
 *   (ollama/lmstudio/azure/glm ignore the openrouter key).
 * - Does NOT mutate the input array or any of its messages.
 */
export function withCacheBreakpoints(
  messages: ModelMessage[],
  stableBoundaryIndex: number,
): ModelMessage[] {
  if (messages.length === 0) return messages;

  const result = messages.map(clearCacheBreakpoints);

  // A: always mark the final message
  const lastIdx = result.length - 1;
  result[lastIdx] = addCacheBreakpoint(result[lastIdx]);

  // B: stable boundary (only if it's a different index and is ≥ 1)
  if (stableBoundaryIndex >= 1 && stableBoundaryIndex < lastIdx) {
    result[stableBoundaryIndex] = addCacheBreakpoint(result[stableBoundaryIndex]);
  }

  return result;
}

/** Mark one message — a tool message on its last result, any other as a whole. */
function addCacheBreakpoint(message: ModelMessage): ModelMessage {
  if (message.role !== 'tool') return setCacheBreakpoint(message);

  for (let i = message.content.length - 1; i >= 0; i--) {
    const part = message.content[i];
    if (part.type !== 'tool-result') continue;
    const content = [...message.content];
    content[i] = setCacheBreakpoint(part);
    return { ...message, content };
  }

  // No result to carry it (approval responses only): mark the message itself.
  return setCacheBreakpoint(message);
}

/** Remove the breakpoints this module placed on a message and on its tool results. */
function clearCacheBreakpoints(message: ModelMessage): ModelMessage {
  const unmarked = unsetCacheBreakpoint(message);
  if (unmarked.role !== 'tool') return unmarked;

  const content = unmarked.content.map((part) =>
    part.type === 'tool-result' ? unsetCacheBreakpoint(part) : part,
  );
  return content.some((part, i) => part !== unmarked.content[i])
    ? { ...unmarked, content }
    : unmarked;
}

function setCacheBreakpoint<T extends CacheMarkable>(target: T): T {
  return {
    ...target,
    providerOptions: {
      ...target.providerOptions,
      openrouter: { ...target.providerOptions?.openrouter, cacheControl: EPHEMERAL_CACHE },
    },
  };
}

/**
 * The exact inverse of `setCacheBreakpoint`: every other provider option is kept,
 * and a container the breakpoint was the only member of goes with it, so a
 * cleared target is indistinguishable from one never marked. Returns the SAME
 * object when there is nothing to clear.
 */
function unsetCacheBreakpoint<T extends CacheMarkable>(target: T): T {
  const options: ProviderOptions | undefined = target.providerOptions;
  if (options?.openrouter?.cacheControl === undefined) return target;

  const { openrouter: { cacheControl: _cacheControl, ...openrouter }, ...others } = options;
  const remaining: ProviderOptions =
    Object.keys(openrouter).length > 0 ? { ...others, openrouter } : others;

  const { providerOptions: _providerOptions, ...rest } = target;
  return (Object.keys(remaining).length > 0 ? { ...rest, providerOptions: remaining } : rest) as T;
}
