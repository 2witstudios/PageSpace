/**
 * The forced cut the retry shell applies after a provider refuses a prompt as longer than the
 * model's context window (CHAT-7), on the messages the shell actually sends: model messages.
 *
 * One agent turn is up to AGENT_MAX_STEPS model calls, and the steps it has already run are not
 * history the turn-start seam (prepareHistoryForModel → buildModelContext) ever sees — they live
 * only in the running call's accumulating message array. So the cut has to work here too, and on
 * every later step of the recovered call (agentLoopPrepareStep applies it per step).
 *
 * Same plan as the UI-message cut in buildModelContext (planOldestFirstTrim): stub the oldest
 * steps' tool payloads first — with capStepToolPayloads' write-aware stubs, so an edit is never
 * re-applied — then drop the oldest steps, never touching the latest user message or the newest
 * step. A step is an assistant message together with the tool message holding its results, so a
 * call and its result are always kept or dropped together.
 */
import type { ModelMessage } from 'ai';
import { CONTEXT_TARGET_RATIO, planOldestFirstTrim, type TrimUnit } from '@pagespace/lib/ai/context-window';
import { estimateTokens } from '@pagespace/lib/monitoring/ai-context-calculator';
import { stubToolPayloads } from './cap-step-tool-payloads';
import { WRITE_TOOLS } from './tool-filtering';

/** Payloads shorter than this are left alone: their stub would be about as long. */
const STUB_MIN_CHARS = 200;

/**
 * Flat estimate for an image or file part. Its encoded bytes say little about what the provider
 * counts (an image is ~1-2k tokens whatever its size), and counting base64 would make one
 * screenshot look like a whole window.
 */
const MEDIA_PART_TOKENS = 1_600;

/** Fixed overhead per message and per part: role, ids and framing. */
const MESSAGE_OVERHEAD_TOKENS = 10;

/** Estimated tokens of model messages: their text, reasoning and tool payloads. */
export function estimateModelMessagesTokens(messages: readonly ModelMessage[]): number {
  let tokens = 0;
  for (const message of messages) {
    tokens += MESSAGE_OVERHEAD_TOKENS;
    if (typeof message.content === 'string') {
      tokens += estimateTokens(message.content);
      continue;
    }
    for (const part of message.content) {
      tokens += MESSAGE_OVERHEAD_TOKENS;
      switch (part.type) {
        case 'text':
        case 'reasoning':
          tokens += estimateTokens(part.text);
          break;
        case 'tool-call':
          tokens += estimateTokens(part.toolName) + estimateTokens(JSON.stringify(part.input ?? null));
          break;
        case 'tool-result':
          tokens += estimateTokens(part.toolName) + estimateTokens(JSON.stringify(part.output ?? null));
          break;
        case 'image':
        case 'file':
          tokens += MEDIA_PART_TOKENS;
          break;
        default:
          tokens += estimateTokens(JSON.stringify(part));
      }
    }
  }
  return tokens;
}

/**
 * The token budget the cut leaves the messages: the target share of the model's window — or of
 * the limit the provider stated in its refusal, when smaller — less the system prompt and tool
 * definitions, which are sent alongside and cannot be cut.
 */
export function overflowRecoveryBudget(params: {
  contextWindowTokens: number;
  overheadTokens: number;
  reportedLimitTokens?: number;
}): number {
  const { contextWindowTokens, overheadTokens, reportedLimitTokens } = params;
  const window =
    reportedLimitTokens && reportedLimitTokens > 0 ? Math.min(contextWindowTokens, reportedLimitTokens) : contextWindowTokens;
  return Math.max(0, Math.floor(window * CONTEXT_TARGET_RATIO) - overheadTokens);
}

/**
 * Group messages into the units the plan works on: a user message, a system message, or an
 * assistant message with the tool messages after it (one step).
 */
function toUnits(messages: ModelMessage[]): ModelMessage[][] {
  const units: ModelMessage[][] = [];
  for (const message of messages) {
    if (message.role === 'tool' && units.length > 0) units[units.length - 1].push(message);
    else units.push([message]);
  }
  return units;
}

/** Whether a step made a write (directly, or dispatched through execute_tool). */
function madeWrite(unit: ModelMessage[]): boolean {
  return unit.some(
    (message) =>
      message.role === 'assistant' &&
      typeof message.content !== 'string' &&
      message.content.some((part) => {
        if (part.type !== 'tool-call') return false;
        const nested = (part.input as { tool_name?: unknown } | null)?.tool_name;
        return WRITE_TOOLS.has(part.toolName) || (typeof nested === 'string' && WRITE_TOOLS.has(nested));
      }),
  );
}

const SKILL_TOOL_NAME = 'load_skill';

/** The skill a step loads: a direct load_skill call, or one dispatched through execute_tool. */
function skillLoaded(unit: ModelMessage[]): string[] {
  const names: string[] = [];
  for (const message of unit) {
    if (message.role !== 'assistant' || typeof message.content === 'string') continue;
    for (const part of message.content) {
      if (part.type !== 'tool-call') continue;
      const input = part.input as { name?: unknown; tool_name?: unknown; parameters?: { name?: unknown } } | null;
      const name =
        part.toolName === SKILL_TOOL_NAME ? input?.name
        : input?.tool_name === SKILL_TOOL_NAME ? input?.parameters?.name
        : undefined;
      if (typeof name === 'string') names.push(name);
    }
  }
  return names;
}

/**
 * Bring model messages within `budgetTokens`, oldest steps first. Returns the same array when
 * nothing had to change, and untouched messages as the same objects.
 */
export function trimModelMessagesToBudget(messages: ModelMessage[], budgetTokens: number): ModelMessage[] {
  const excess = estimateModelMessagesTokens(messages) - Math.max(0, budgetTokens);
  if (excess <= 0) return messages;

  const units = toUnits(messages);
  const stubbed = units.map((unit) => stubToolPayloads(unit, STUB_MIN_CHARS));
  // The running turn's writes are stubbed but never dropped: their stub says the change already
  // happened, and without it the model would make the change again (a second page, a repeated
  // append). Earlier turns are finished, so their steps may go like any other.
  let latestUser = -1;
  units.forEach((unit, i) => {
    if (unit[0].role === 'user') latestUser = i;
  });
  // The newest load of each skill is the agent's active instructions: never cut. Superseded
  // loads decay like any read, with the stub's advice to call the tool again.
  const newestSkillLoad = new Map<string, number>();
  units.forEach((unit, i) => skillLoaded(unit).forEach((name) => newestSkillLoad.set(name, i)));
  const activeSkillUnits = new Set(newestSkillLoad.values());
  const trimUnits: TrimUnit[] = units.map((unit, i) => {
    const tokens = estimateModelMessagesTokens(unit);
    // A system message stays where it is; an active skill load stays whole.
    const fixed = unit[0].role === 'system' || activeSkillUnits.has(i);
    return {
      // Only a person's message counts as the latest user message the plan protects.
      role: unit[0].role === 'user' ? 'user' : 'assistant',
      tokens,
      stubbedTokens: fixed ? tokens : estimateModelMessagesTokens(stubbed[i]),
      droppable: !fixed && !(i > latestUser && madeWrite(unit)),
    };
  });

  const actions = planOldestFirstTrim(trimUnits, excess);
  if (actions.every((action) => action === 'keep')) return messages;

  return units.flatMap((unit, i) => (actions[i] === 'drop' ? [] : actions[i] === 'stub' ? stubbed[i] : unit));
}
