import {
  estimateMessageTokens,
  getContextWindowSize,
} from '../monitoring/ai-context-calculator';
import { SKILL_TOOL_NAME, loadedSkillName, newestSkillLoads, requestedSkillName } from './skill-loads';
import { capToolOutput } from './tool-output-cap';
import { APPROVED_IMAGE_NOT_KEPT_NOTE, describeApprovedRead, isShowableApprovedImage } from '../env-bridge/approved-read';

export interface CompactionMessagePart {
  type: string;
  text?: string;
  mediaType?: string;
  filename?: string;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  input?: unknown; // SDK UIMessage dialect: the call's arguments
  result?: unknown;
  output?: unknown; // SDK UIMessage dialect (type: 'tool-{name}')
}

export interface CompactionMessage {
  id?: string;
  role: 'user' | 'assistant';
  parts?: CompactionMessagePart[];
  createdAt?: Date;
}

export interface CompactionState {
  summaryVersion: number;
  compactedUpToMessageId: string | null;
  compactedUpToCreatedAt: Date | null;
  summary: string;
  summaryTokens: number;
  lastCompactedAt: Date | null;
  summarizerModel: string | null;
}

export interface CompactionConfig {
  triggerRatio?: number;
  hardRatio?: number;
  targetRatio?: number;
  minTailMessages?: number;
  minSecondsBetweenCompactions?: number;
  maxSummaryTokens?: number;
}

export type CompactionPlanReason = 'over-soft-threshold' | 'summary-over-cap';

export interface CompactionPlan {
  reason: CompactionPlanReason;
  cutBeforeIndex: number;
  estimatedTailTokens: number;
  messagesToSummarize: CompactionMessage[];
  compactedUpToMessageId: string | null;
  compactedUpToCreatedAt: Date | null;
  currentSummaryVersion: number | null;
  previousSummary: string | null;
}

export interface BuildModelContextResult {
  tailMessages: CompactionMessage[];
  summaryMessage: CompactionMessage | null;
  estimatedTotalTokens: number;
  usageRatio: number;
  needsCompaction: boolean;
  emergencyTruncated: boolean;
  compactionPlan: CompactionPlan | null;
}

export interface BuildModelContextParams {
  messages: CompactionMessage[];
  compaction: CompactionState | null;
  model: string;
  provider?: string;
  systemPromptTokens: number;
  toolTokens: number;
  config?: CompactionConfig;
  /**
   * The provider refused this context as too long (CHAT-7): cut to the target ratio now,
   * whatever our own estimate says, and plan a compaction of everything before the active
   * turn. Unlike the 0.95 hard cut this ignores minTailMessages and may drop whole older
   * messages, because the alternative is a conversation the model cannot answer at all.
   */
  forceHardCut?: boolean;
  /**
   * A context limit the provider stated in its refusal. Used instead of our own window
   * table when smaller, since the table can over-estimate (a local model loaded short).
   */
  contextWindowOverride?: number;
}

/**
 * The share of the context window a cut aims to leave the transcript: the 0.95 hard cut,
 * the forced cut after a provider refusal, and the retry shell's in-turn overflow cut
 * (apps/web context-overflow-trim.ts) all target it.
 */
export const CONTEXT_TARGET_RATIO = 0.40;

const DEFAULT_CONFIG: Required<CompactionConfig> = {
  triggerRatio: 0.75,
  hardRatio: 0.95,
  targetRatio: CONTEXT_TARGET_RATIO,
  minTailMessages: 6,
  minSecondsBetweenCompactions: 60,
  maxSummaryTokens: 4000,
};

// --- exported internals for tests ---

export function applyPointerCut(
  messages: CompactionMessage[],
  compaction: Pick<CompactionState, 'compactedUpToMessageId' | 'compactedUpToCreatedAt'> | null
): number {
  if (!compaction) return 0;
  if (!compaction.compactedUpToMessageId && !compaction.compactedUpToCreatedAt) return 0;

  // Id match
  if (compaction.compactedUpToMessageId) {
    const idx = messages.findIndex((m) => m.id === compaction.compactedUpToMessageId);
    if (idx !== -1) return idx + 1;
  }

  // createdAt fallback
  if (compaction.compactedUpToCreatedAt) {
    const cutAt = compaction.compactedUpToCreatedAt;
    let idx = messages.findIndex((m) => m.createdAt && m.createdAt > cutAt);
    if (idx === -1) return messages.length; // summary covers everything
    // Walk forward to the next user turn
    while (idx < messages.length && messages[idx].role !== 'user') {
      idx++;
    }
    return idx;
  }

  return 0;
}

export function findUserTurnCut(
  tail: CompactionMessage[],
  options: {
    contextWindow: number;
    systemPromptTokens: number;
    toolTokens: number;
    summaryTokens: number;
    targetRatio: number;
  }
): number {
  const { contextWindow, systemPromptTokens, toolTokens, summaryTokens, targetRatio } = options;
  const targetTokens = Math.floor(contextWindow * targetRatio);
  const overhead = systemPromptTokens + toolTokens + summaryTokens;
  const messagesBudget = Math.max(0, targetTokens - overhead);

  // Walk backward from the end; accumulate until we exceed the budget
  let accumulatedTokens = 0;
  for (let i = tail.length - 1; i >= 0; i--) {
    const msgTokens = estimateMessageTokens(tail[i] as Parameters<typeof estimateMessageTokens>[0]);
    if (accumulatedTokens + msgTokens > messagesBudget) {
      // Would exceed budget; cut here (keep tail[i+1..])
      // Walk forward from i+1 to find the next user-turn boundary
      let cutIdx = i + 1;
      while (cutIdx < tail.length && tail[cutIdx].role !== 'user') {
        cutIdx++;
      }
      return cutIdx;
    }
    accumulatedTokens += msgTokens;
  }

  // All messages fit within budget
  return 0;
}

export function validateTailIntegrity(messages: CompactionMessage[]): boolean {
  if (messages.length === 0) return true;
  if (messages[0].role !== 'user') return false;

  for (const msg of messages) {
    const parts = msg.parts ?? [];
    const toolCallIds = new Set(
      parts.filter((p) => p.type === 'tool-call').map((p) => p.toolCallId)
    );
    for (const part of parts) {
      if (part.type === 'tool-result' && !toolCallIds.has(part.toolCallId)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Detect the synthetic summary message produced by formatSummaryMessage.
 * The sentinel is: no DB id AND the first text part starts with the
 * <conversation_summary> wrapper. Every consumer that needs to split summary
 * from tail (context-assembly seam, v1 completions route) must use this helper
 * so the sentinel format lives in exactly one place.
 */
export function isSyntheticSummaryMessage(msg: CompactionMessage): boolean {
  const text = msg.parts?.find((p) => p.type === 'text')?.text ?? '';
  return !msg.id && text.startsWith('<conversation_summary>');
}

export function formatSummaryMessage(summary: string): CompactionMessage {
  const text = [
    '<conversation_summary>',
    summary,
    '</conversation_summary>',
    '',
    'Earlier conversation history has been condensed above. Full history is retrievable via read_conversation or regex_search.',
  ].join('\n');
  return { role: 'user', parts: [{ type: 'text', text }] };
}

export function stripNonTextForSummarizer(messages: CompactionMessage[]): CompactionMessage[] {
  return messages.map((msg) => {
    if (!msg.parts) return msg;
    const parts: CompactionMessagePart[] = msg.parts.map((part) => {
      if (part.type === 'file') {
        const label = part.filename ?? 'unknown';
        const mime = part.mediaType ?? 'unknown';
        return { type: 'text', text: `[attachment: ${label} (${mime})]` };
      }
      return part;
    });
    return { ...msg, parts };
  });
}

function estimateTailTokens(tail: CompactionMessage[]): number {
  return tail.reduce(
    (sum, m) => sum + estimateMessageTokens(m as Parameters<typeof estimateMessageTokens>[0]),
    0
  );
}

const TOOL_RESULT_MAX_CHARS = 8000;

function isToolOutputPartForCap(part: CompactionMessagePart): boolean {
  if (part.type === 'tool-result') return true;
  // SDK UIMessage dialect: type is 'tool-{name}' with an output field
  if (
    part.type !== 'text' &&
    part.type !== 'file' &&
    part.type !== 'step-start' &&
    part.type.startsWith('tool-') &&
    'output' in part
  ) {
    return true;
  }
  return false;
}

/** The skill whose instructions a tool-output part holds; `call` is a canonical result's own call. */
function resultSkillName(part: CompactionMessagePart, call: CompactionMessagePart | undefined): string | undefined {
  if (part.type !== 'tool-result') return loadedSkillName(part.type.replace(/^tool-/, ''), part.input, part.output);
  const toolName = part.toolName ?? call?.toolName;
  return loadedSkillName(toolName, call?.toolName === toolName ? call?.args : undefined, part.result);
}

/**
 * Every skill load in these messages: its position (`messageIndex:partIndex`) and skill
 * name, in order. A canonical `tool-result` carries no input, so its call is found by
 * `toolCallId`: the latest one before it, since some providers reuse ids.
 */
function skillLoadsByPosition(messages: CompactionMessage[]): Map<string, string> {
  const loads = new Map<string, string>();
  const calls = new Map<string | undefined, CompactionMessagePart>();
  messages.forEach((msg, messageIndex) => {
    msg.parts?.forEach((part, partIndex) => {
      if (part.type === 'tool-call') calls.set(part.toolCallId, part);
      if (!isToolOutputPartForCap(part)) return;
      const name = resultSkillName(part, calls.get(part.toolCallId));
      if (name) loads.set(`${messageIndex}:${partIndex}`, name);
    });
  });
  return loads;
}

/** Positions of the newest load of each skill, oldest first. */
const newestSkillLoadPositions = (loads: ReadonlyMap<string, string>): string[] =>
  newestSkillLoads([...loads].map(([position, name]) => [name, position] as const));

/** A skill load cut to `maxChars`, ending with how to get it back: the cut takes the load's own reload line. */
function capSkillLoad(instructions: string, name: string, maxChars: number): string {
  if (JSON.stringify(instructions).length <= maxChars) return instructions;
  const note =
    `\n[Only the start of this skill is shown here. Unless its full instructions appear elsewhere in the ` +
    `conversation, call ${SKILL_TOOL_NAME}("${name}") again before continuing work in that area.]`;
  return `${capToolOutput(instructions, maxChars - JSON.stringify(note).length)}${note}`;
}

/**
 * Truncate oversized tool-result parts within each message (pure: returns
 * copies of the messages it changes).
 *
 * Runs on every replayed history, after hard truncation, so a tool result
 * from an earlier turn reaches the model at no more than `maxChars` (8000) —
 * not only when the window is short. That is deliberate (Chat turn contract,
 * Design C): an earlier result is context the model has moved past; a fresh
 * read gets the full text, and the current turn's own results are bounded
 * separately (capStepToolPayloads, 24k). It also covers the case hard
 * truncation cannot: the minTailMessages floor preventing any cut (e.g. 6
 * messages with 40k-token tool results each). Any JSON output is capped —
 * string or object — by `capToolOutput`; media bytes are left to
 * budgetToolResultMedia.
 *
 * Two exceptions stay whole:
 *
 * - The newest load of each skill (#3073). Those are the agent's active
 *   instructions, not context it has moved past. Only a genuine load_skill
 *   result counts (loadedSkillName). An older load of the same skill is capped
 *   like any result, but what is left ends with how to reload it.
 *   buildModelContext withdraws this exception when the skills themselves
 *   would overflow the window.
 * - An image the owner of a connected computer just approved. The turn resumes
 *   with that answer as the LAST message, and half an image is no image, so it
 *   stays whole there (the approval wire bounds it at 200k base64 characters).
 *   Any other approved read is described, not carried, and described before the
 *   cap, so a cut never makes a whole file look partly read.
 */
export function capToolResultSize(
  messages: CompactionMessage[],
  maxChars = TOOL_RESULT_MAX_CHARS,
): CompactionMessage[] {
  const loads = skillLoadsByPosition(messages);
  return capToolResultsExcept(messages, maxChars, loads, new Set(newestSkillLoadPositions(loads)));
}

/** capToolResultSize, given the skill loads and which of them to leave whole. */
function capToolResultsExcept(
  messages: CompactionMessage[],
  maxChars: number,
  skillLoads: ReadonlyMap<string, string>,
  whole: ReadonlySet<string>,
): CompactionMessage[] {
  return messages.map((msg, index) => {
    if (!msg.parts) return msg;
    const isLast = index === messages.length - 1;
    let didCap = false;
    const parts = msg.parts.map((part, partIndex) => {
      const position = `${index}:${partIndex}`;
      if (!isToolOutputPartForCap(part) || whole.has(position)) return part;
      // Canonical format: `result` field; SDK UIMessage format: `output` field
      const stored = 'result' in part ? part.result : part.output;
      if (isLast && isShowableApprovedImage(stored)) return part;
      const skill = skillLoads.get(position);
      // Strings AND objects: an object output (read_page, sandbox runs) used
      // to pass through whole. Media bytes are left to budgetToolResultMedia.
      const capped =
        skill !== undefined && typeof stored === 'string'
          ? capSkillLoad(stored, skill, maxChars)
          : capToolOutput(describeApprovedRead(stored, APPROVED_IMAGE_NOT_KEPT_NOTE, maxChars), maxChars);
      if (capped === stored) return part;
      didCap = true;
      return 'result' in part ? { ...part, result: capped } : { ...part, output: capped };
    });
    return didCap ? { ...msg, parts } : msg;
  });
}

// --- step-level trimming (CHAT-7) ---

/**
 * One thing the forced cut can shrink or remove: a user message, or one STEP of an
 * assistant turn (a model call: its text, its tool calls and those calls' results).
 * Steps rather than messages because one autonomous turn is a single assistant row
 * of up to 100 steps, and the whole-turn cut cannot touch it.
 */
export interface TrimUnit {
  role: 'user' | 'assistant';
  /** Estimated tokens as it stands. */
  tokens: number;
  /** Estimated tokens with its tool inputs and results replaced by stubs (≤ tokens). */
  stubbedTokens: number;
  /** Whether the cut may remove it outright (stubbing is always allowed). */
  droppable: boolean;
}

export type TrimAction = 'keep' | 'stub' | 'drop';

/**
 * Plan which units to stub and which to drop so `excessTokens` leave the context.
 *
 * Oldest first, in two passes: first stub the payloads of the oldest steps, which keeps the
 * shape of what the agent did while giving up the bytes it can re-fetch; only when that is not
 * enough, drop the oldest units. The latest user message and the newest unit are never touched:
 * they are the request being answered and the step the model is acting on. After dropping, a
 * user message always comes first, as providers require.
 *
 * Pure and dialect-free: the UI-message adapter below (trimTailSteps) and the model-message
 * adapter the retry shell uses (apps/web context-overflow-trim.ts) share this one plan.
 */
export function planOldestFirstTrim(units: TrimUnit[], excessTokens: number): TrimAction[] {
  const actions: TrimAction[] = units.map(() => 'keep');
  if (excessTokens <= 0) return actions;

  let latestUser = -1;
  units.forEach((u, i) => {
    if (u.role === 'user') latestUser = i;
  });
  const isProtected = (i: number) => i === latestUser || i === units.length - 1;

  let removed = 0;
  for (let i = 0; i < units.length && removed < excessTokens; i++) {
    if (isProtected(i)) continue;
    const saving = units[i].tokens - units[i].stubbedTokens;
    if (saving <= 0) continue;
    actions[i] = 'stub';
    removed += saving;
  }
  if (removed >= excessTokens) return actions;

  const drop = (i: number) => {
    removed += actions[i] === 'stub' ? units[i].stubbedTokens : units[i].tokens;
    actions[i] = 'drop';
  };
  for (let i = 0; i < units.length && removed < excessTokens; i++) {
    if (!isProtected(i) && units[i].droppable) drop(i);
  }

  // Never leave an assistant step ahead of every user message.
  for (let i = 0; i < units.length; i++) {
    if (actions[i] === 'drop') continue;
    if (units[i].role === 'user' || isProtected(i) || !units[i].droppable) break;
    drop(i);
  }
  // An undroppable step (an active skill load) can still end up first: give it back the
  // nearest user message dropped ahead of it, then keep cutting after it so the reduction is
  // still met where it can be — a little over budget only when nothing else may go.
  const firstKept = actions.findIndex((action) => action !== 'drop');
  if (firstKept > 0 && units[firstKept].role !== 'user') {
    let restored = -1;
    for (let i = firstKept - 1; i >= 0; i--) {
      if (units[i].role === 'user') {
        restored = i;
        break;
      }
    }
    if (restored >= 0) {
      actions[restored] = 'keep';
      removed -= units[restored].tokens;
      for (let i = restored + 1; i < units.length && removed < excessTokens; i++) {
        if (actions[i] !== 'drop' && !isProtected(i) && units[i].droppable) drop(i);
      }
    }
  }
  return actions;
}

const TRIM_STUB_MIN_CHARS = 200;

const trimStub = (what: 'input' | 'output', toolName: string) =>
  toolName === SKILL_TOOL_NAME
    ? `[Skill instructions removed to fit the model's context window. Call ${SKILL_TOOL_NAME} again ` +
      `for this skill before continuing work in that area.]`
    : `[${toolName} ${what} removed to fit the model's context window. This call already ran: ` +
      `do not repeat a change it made; read the current state again if you need it.]`;

/** The skill a call part loads: an SDK `tool-{name}` part's input, or a canonical call's args. */
const skillLoaded = (part: CompactionMessagePart): string | undefined =>
  part.type === 'tool-call'
    ? requestedSkillName(part.toolName, part.args)
    : requestedSkillName(part.type.replace(/^tool-/, ''), part.input);

const payloadChars = (value: unknown): number =>
  value === undefined ? 0 : typeof value === 'string' ? value.length : (JSON.stringify(value) ?? '').length;

/** The part with its tool input and output (either dialect) replaced by short stubs. */
function stubToolPart(part: CompactionMessagePart): CompactionMessagePart {
  // Both dialects: canonical `tool-call`/`tool-result` (args/result) and SDK `tool-{name}` (input/output).
  if (!part.type.startsWith('tool-')) return part;
  const toolName = part.toolName ?? part.type.replace(/^tool-/, '');
  const next: CompactionMessagePart = { ...part };
  let changed = false;
  if (payloadChars(part.args) > TRIM_STUB_MIN_CHARS) {
    next.args = { elided: trimStub('input', toolName) };
    changed = true;
  }
  if (payloadChars(part.result) > TRIM_STUB_MIN_CHARS) {
    next.result = trimStub('output', toolName);
    changed = true;
  }
  if (payloadChars(part.input) > TRIM_STUB_MIN_CHARS) {
    next.input = { elided: trimStub('input', toolName) };
    changed = true;
  }
  if (payloadChars(part.output) > TRIM_STUB_MIN_CHARS) {
    next.output = trimStub('output', toolName);
    changed = true;
  }
  return changed ? next : part;
}

/** Tokens of these parts alone: estimateMessageTokens minus its fixed per-message overhead. */
function partsTokens(role: CompactionMessage['role'], parts: CompactionMessagePart[]): number {
  const empty = estimateMessageTokens({ role, parts: [] } as unknown as Parameters<typeof estimateMessageTokens>[0]);
  return estimateMessageTokens({ role, parts } as unknown as Parameters<typeof estimateMessageTokens>[0]) - empty;
}

/**
 * Step ranges for an assistant message that carries no `step-start` parts — the shape of every
 * row reloaded from the database (reconstructFromStructuredContent drops them). Each tool part
 * closes a unit (with any text before it): an SDK `tool-{name}` part holds its call and result,
 * so it stands alone; a canonical `tool-result` closes one only once every `tool-call` opened in
 * that unit has its result, so parallel calls and their results stay together.
 */
function inferredStepRanges(parts: CompactionMessagePart[]): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const open = new Set<string | undefined>();
  let start = 0;
  parts.forEach((part, i) => {
    if (part.type === 'tool-call') {
      open.add(part.toolCallId);
      return;
    }
    if (!part.type.startsWith('tool-')) return;
    if (part.type === 'tool-result') open.delete(part.toolCallId);
    if (open.size === 0) {
      ranges.push([start, i + 1]);
      start = i + 1;
    }
  });
  if (start < parts.length || ranges.length === 0) ranges.push([start, parts.length]);
  return ranges;
}

/** [start, end) part ranges of each step in an assistant message; one range for a user message. */
function stepRanges(message: CompactionMessage): Array<[number, number]> {
  const parts = message.parts ?? [];
  if (message.role === 'user') return [[0, parts.length]];
  if (!parts.some((part) => part.type === 'step-start')) return inferredStepRanges(parts);
  const ranges: Array<[number, number]> = [];
  let start = 0;
  parts.forEach((part, i) => {
    if (part.type === 'step-start' && i > start) {
      ranges.push([start, i]);
      start = i;
    }
  });
  ranges.push([start, parts.length]);
  return ranges;
}

/**
 * Bring a tail within `budgetTokens` by stubbing, then dropping, the oldest steps
 * (planOldestFirstTrim). Messages it does not touch are returned as the same objects.
 *
 * `dropWholeMessages: false` is the 0.95 hard cut's mode: it never removes a message,
 * only steps inside assistant messages, and always keeps each message's newest step — so
 * minTailMessages still holds. `true` is the forced cut after a provider refusal, which
 * may also drop whole older messages, user messages included.
 */
export function trimTailSteps(
  tail: CompactionMessage[],
  budgetTokens: number,
  options: { dropWholeMessages: boolean },
): CompactionMessage[] {
  const excess = estimateTailTokens(tail) - Math.max(0, budgetTokens);
  if (excess <= 0) return tail;

  const ranges = tail.map(stepRanges);
  const units: TrimUnit[] = [];
  // The newest load of each skill is the agent's active instructions: the cut leaves those
  // units whole (as elision does), and superseded loads decay with a pointer to load_skill.
  const skillLoads: Array<[string, number]> = [];
  tail.forEach((message, m) => {
    const parts = message.parts ?? [];
    ranges[m].forEach((range, r) => {
      const slice = parts.slice(range[0], range[1]);
      for (const part of slice) {
        const skill = skillLoaded(part);
        if (skill) skillLoads.push([skill, units.length]);
      }
      units.push({
        role: message.role,
        tokens: partsTokens(message.role, slice),
        stubbedTokens: partsTokens(message.role, slice.map(stubToolPart)),
        droppable: options.dropWholeMessages || (message.role === 'assistant' && r < ranges[m].length - 1),
      });
    });
  });
  for (const u of newestSkillLoads(skillLoads)) {
    units[u] = { ...units[u], stubbedTokens: units[u].tokens, droppable: false };
  }

  const actions = planOldestFirstTrim(units, excess);
  if (actions.every((a) => a === 'keep')) return tail;

  const out: CompactionMessage[] = [];
  let u = 0;
  tail.forEach((message, m) => {
    const mine = ranges[m].map((range) => ({ range, action: actions[u++] }));
    if (mine.every((e) => e.action === 'keep')) {
      out.push(message);
      return;
    }
    const parts = message.parts ?? [];
    const kept: CompactionMessagePart[] = [];
    for (const { range, action } of mine) {
      if (action === 'drop') continue;
      const slice = parts.slice(range[0], range[1]);
      kept.push(...(action === 'stub' ? slice.map(stubToolPart) : slice));
    }
    if (kept.length > 0) out.push({ ...message, parts: kept });
  });
  return out;
}

/** Index of the latest user message in a tail, or -1. */
function latestUserIndex(tail: CompactionMessage[]): number {
  for (let i = tail.length - 1; i >= 0; i--) if (tail[i].role === 'user') return i;
  return -1;
}

export function buildModelContext(params: BuildModelContextParams): BuildModelContextResult {
  const {
    messages,
    compaction,
    model,
    provider,
    systemPromptTokens,
    toolTokens,
    config: rawConfig,
    forceHardCut = false,
    contextWindowOverride,
  } = params;

  const config = { ...DEFAULT_CONFIG, ...rawConfig };
  const tableWindow = getContextWindowSize(model, provider);
  const contextWindow =
    contextWindowOverride && contextWindowOverride > 0 ? Math.min(tableWindow, contextWindowOverride) : tableWindow;

  let tailStart = applyPointerCut(messages, compaction);
  let tail = messages.slice(tailStart);
  // Defensive integrity gate: applyPointerCut lands on user turns for well-formed
  // histories, but edited/imported histories can leave the remainder starting
  // mid-turn. When validation fails because of the start role, advance the cut to
  // the next user turn. The other failure mode (orphaned tool-results inside a
  // message) is repaired upstream by sanitizeMessagesForModel, not by moving the cut.
  if (tail.length > 0 && !validateTailIntegrity(tail) && tail[0].role !== 'user') {
    let next = tailStart + 1;
    while (next < messages.length && messages[next].role !== 'user') next++;
    if (next < messages.length) {
      tailStart = next;
      tail = messages.slice(tailStart);
    }
  }

  const summaryMessage = compaction?.summary ? formatSummaryMessage(compaction.summary) : null;
  // Use the token count of the *formatted* summary (includes wrapper text overhead)
  // rather than the stored raw-summary token count to get accurate budget calculations.
  const summaryTokens = summaryMessage
    ? estimateMessageTokens(summaryMessage as Parameters<typeof estimateMessageTokens>[0])
    : 0;

  const tailTokens = estimateTailTokens(tail);
  const totalTokens = systemPromptTokens + toolTokens + summaryTokens + tailTokens;
  const usageRatio = totalTokens / contextWindow;
  const needsCompaction = forceHardCut || usageRatio >= config.triggerRatio;

  let tailMessages = tail;
  let emergencyTruncated = false;
  let compactionPlan: CompactionPlan | null = null;

  // Summary over cap takes priority
  if (compaction && compaction.summaryTokens > config.maxSummaryTokens) {
    compactionPlan = {
      reason: 'summary-over-cap',
      cutBeforeIndex: tailStart,
      estimatedTailTokens: tailTokens,
      messagesToSummarize: [],
      compactedUpToMessageId: compaction.compactedUpToMessageId,
      compactedUpToCreatedAt: compaction.compactedUpToCreatedAt,
      currentSummaryVersion: compaction.summaryVersion,
      previousSummary: compaction.summary,
    };
  }

  const cutOptions = {
    contextWindow,
    systemPromptTokens,
    toolTokens,
    summaryTokens,
    targetRatio: config.targetRatio,
  };

  const hasEnoughTail = tail.length > config.minTailMessages;

  // Soft threshold: emit plan, context unchanged
  if (!compactionPlan && usageRatio >= config.triggerRatio && hasEnoughTail) {
    const cutIdx = findUserTurnCut(tail, cutOptions);
    const preCut = tail.slice(0, cutIdx);
    // Need ≥1 full user turn pre-cut (user + assistant pair)
    const hasFullUserTurnPreCut = preCut.length >= 2 && preCut[0].role === 'user';

    if (hasFullUserTurnPreCut && cutIdx > 0 && cutIdx < tail.length) {
      const messagesToSummarize = preCut;
      const lastMsg = messagesToSummarize[messagesToSummarize.length - 1];
      compactionPlan = {
        reason: 'over-soft-threshold',
        cutBeforeIndex: tailStart + cutIdx,
        estimatedTailTokens: estimateTailTokens(tail.slice(cutIdx)),
        messagesToSummarize,
        compactedUpToMessageId: lastMsg?.id ?? null,
        compactedUpToCreatedAt: lastMsg?.createdAt ?? null,
        currentSummaryVersion: compaction?.summaryVersion ?? null,
        previousSummary: compaction?.summary ?? null,
      };
    }
  }

  const messagesBudget = Math.max(
    0,
    Math.floor(contextWindow * config.targetRatio) - (systemPromptTokens + toolTokens + summaryTokens),
  );

  // Forced cut (CHAT-7): the provider refused this context. Plan a compaction of everything
  // before the active turn, then trim oldest-first to the target, inside turns as well as
  // across them — the whole-turn cut alone would throw away the newest prior turn whole
  // rather than first giving up the payloads of its oldest steps.
  if (forceHardCut) {
    if (!compactionPlan || compactionPlan.reason !== 'summary-over-cap') {
      let cutIdx = findUserTurnCut(tail, cutOptions);
      if (cutIdx <= 0 || cutIdx >= tail.length) cutIdx = latestUserIndex(tail);
      const preCut = tail.slice(0, Math.max(cutIdx, 0));
      if (cutIdx > 0 && preCut.length >= 2 && preCut[0].role === 'user') {
        const lastMsg = preCut[preCut.length - 1];
        compactionPlan = {
          reason: 'over-soft-threshold',
          cutBeforeIndex: tailStart + cutIdx,
          estimatedTailTokens: estimateTailTokens(tail.slice(cutIdx)),
          messagesToSummarize: preCut,
          compactedUpToMessageId: lastMsg?.id ?? null,
          compactedUpToCreatedAt: lastMsg?.createdAt ?? null,
          currentSummaryVersion: compaction?.summaryVersion ?? null,
          previousSummary: compaction?.summary ?? null,
        };
      }
    }
    tailMessages = trimTailSteps(tail, messagesBudget, { dropWholeMessages: true });
    emergencyTruncated = tailMessages !== tail;
  }

  // Hard threshold: inline truncation
  if (!forceHardCut && usageRatio >= config.hardRatio && hasEnoughTail) {
    let cutIdx = findUserTurnCut(tail, cutOptions);
    let newTail = cutIdx > 0 ? tail.slice(cutIdx) : tail;

    // If target ratio is too aggressive and leaves fewer than minTailMessages,
    // fall back to keeping the last minTailMessages (scanning backward to a user turn)
    if (newTail.length < config.minTailMessages) {
      const keepCount = Math.min(config.minTailMessages, tail.length);
      let fallbackStart = tail.length - keepCount;
      // Walk forward to find a user turn
      while (fallbackStart < tail.length && tail[fallbackStart].role !== 'user') {
        fallbackStart++;
      }
      if (fallbackStart < tail.length && fallbackStart > 0) {
        cutIdx = fallbackStart;
        newTail = tail.slice(cutIdx);
      }
    }

    // Guard: kept tail must have at least minTailMessages and cut must be non-trivial
    if (cutIdx > 0 && newTail.length >= config.minTailMessages) {
      tailMessages = newTail;
      emergencyTruncated = true;

      // Update plan for the emergency cut if not already summary-over-cap
      if (!compactionPlan || compactionPlan.reason !== 'summary-over-cap') {
        const messagesToSummarize = tail.slice(0, cutIdx);
        const lastMsg = messagesToSummarize[messagesToSummarize.length - 1];
        compactionPlan = {
          reason: 'over-soft-threshold',
          cutBeforeIndex: tailStart + cutIdx,
          estimatedTailTokens: estimateTailTokens(newTail),
          messagesToSummarize,
          compactedUpToMessageId: lastMsg?.id ?? null,
          compactedUpToCreatedAt: lastMsg?.createdAt ?? null,
          currentSummaryVersion: compaction?.summaryVersion ?? null,
          previousSummary: compaction?.summary ?? null,
        };
      }
    }
  }

  // Still over the hard threshold after the whole-turn cut — typically one autonomous turn
  // of many tool steps, a single assistant row no whole-turn cut can touch (and which the
  // minTailMessages floor shields anyway). Trim inside the assistant turns, oldest steps
  // first, without removing any message.
  if (!forceHardCut) {
    const overhead = systemPromptTokens + toolTokens + summaryTokens;
    if ((overhead + estimateTailTokens(tailMessages)) / contextWindow >= config.hardRatio) {
      const trimmed = trimTailSteps(tailMessages, messagesBudget, { dropWholeMessages: false });
      if (trimmed !== tailMessages) {
        tailMessages = trimmed;
        emergencyTruncated = true;
      }
    }
  }

  // Safety net: cap oversized tool-result strings within each message.
  // Hard truncation can only drop whole messages; when minTailMessages prevents
  // any cut (e.g. 6 messages each containing 40k-token read_page results) this
  // trims within the remaining messages so the model never sees a 400-error context.
  //
  // The newest load of each skill is exempt, and the trims above leave it whole too. So if
  // the skills themselves are what overflows the window, nothing has cut them yet: give the
  // exemption up, oldest load first, only as far as needed.
  const uncapped = tailMessages;
  const skillLoads = skillLoadsByPosition(uncapped);
  const whole = newestSkillLoadPositions(skillLoads);
  const cap = () => capToolResultsExcept(uncapped, TOOL_RESULT_MAX_CHARS, skillLoads, new Set(whole));
  const overWindow = () =>
    (systemPromptTokens + toolTokens + summaryTokens + estimateTailTokens(tailMessages)) / contextWindow >= config.hardRatio;
  tailMessages = cap();
  while (whole.length > 0 && overWindow()) {
    whole.shift();
    tailMessages = cap();
  }

  const finalTailTokens = estimateTailTokens(tailMessages);
  const finalTotal = systemPromptTokens + toolTokens + summaryTokens + finalTailTokens;

  return {
    tailMessages,
    summaryMessage,
    estimatedTotalTokens: finalTotal,
    usageRatio: finalTotal / contextWindow,
    needsCompaction,
    emergencyTruncated,
    compactionPlan,
  };
}
