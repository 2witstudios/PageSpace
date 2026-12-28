/**
 * Bound the context an agent loop spends on its own oversized tool payloads.
 *
 * Everything else that reclaims context — sliding-window compaction and stale
 * tool-output elision — runs once per TURN, inside prepareHistoryForModel. A
 * single turn, though, is up to AGENT_MAX_STEPS (100) model calls, and between
 * those steps nothing reclaimed anything: four of the six loops had no
 * `prepareStep` at all, and the two that did only re-marked cache breakpoints
 * with it. So the transcript the provider is handed grows monotonically for
 * the whole turn, and an agent moving large payloads pays for every earlier one
 * on every later step.
 *
 * That is the shape behind #2461. Driving the real loop measures dead-linear
 * growth in BOTH directions — ~+103 KB per step for arguments the model writes,
 * ~+100 KB per step for results it reads — until the window is exhausted and the
 * provider starts emitting tool calls with no argument tokens at all. The
 * reporter's agent did both at once: `readFile` a JSON chunk (large result), then
 * `edit_sheet_cells` it (large arguments). Capping only one direction would have
 * left the bug reproducible for the other.
 *
 * Elision could not have caught this, and adding `execute_tool` to
 * DEFAULT_ELIDABLE_TOOLS would not have either: elision and `capToolResultSize`
 * both run between turns, never between steps.
 *
 * What is capped, and what is deliberately kept:
 *
 * - Tool ARGUMENTS: everything but the newest STEP's calls. Arguments are content
 *   the model itself just wrote, and the result of the call is still in front of
 *   it, so an older payload is the cheapest thing in the transcript to give up.
 *   A step that issued three calls in parallel is one step: keeping one of the
 *   three and capping its siblings would be an arbitrary place to draw the line.
 * - Tool RESULTS: everything but the newest few STEPS. A result is information
 *   the model READ and may still be consuming — a gather-then-act agent reads two
 *   or three files before it writes anything, and capping those would break it
 *   mid-thought. Retention is by step, not by result part, because one step can
 *   read four files in parallel and land four results in a single tool message.
 *   The number of steps kept is a heuristic; what matters is that retention is
 *   constant in the number of steps rather than growing with it.
 * - SKILLS: the newest load of each skill, however many steps ago (#3073). Its
 *   result is the instructions the agent is working from, not something it read
 *   and moved past. Only a genuine load_skill result counts, called directly or
 *   through `execute_tool`; an older load of the same skill is capped, with a stub
 *   that names the call to reload it. This adds at most one body per skill, and
 *   the overflow cut (context-overflow-trim.ts) still bounds the whole.
 *
 * Capping only ever rewrites the messages SENT for one step. The run's recorded
 * steps keep every payload at full size, so persistence and the activity log see
 * exactly what the agent really sent and received (asserted in the tests).
 */
import type { ModelMessage, ToolCallPart, ToolResultPart } from 'ai';
import { SKILL_TOOL_NAME, newestSkillLoads, skillLoad, type SkillLoad } from '@pagespace/lib/ai/skill-loads';
import { WRITE_TOOLS } from './tool-filtering';
import { budgetToolResultMedia } from './tool-result-media-budget';

/** Not exported by `ai`, but reachable from the part that carries it. */
type ToolResultOutput = ToolResultPart['output'];

/**
 * Ceiling on a single serialized tool payload, in characters.
 *
 * Deliberately looser than the 8 000-char cap `capToolResultSize` puts on tool
 * outputs between turns. That one trims history the model has already moved past;
 * this one runs while the work is still in flight, when a payload is far more
 * likely to still matter. 24 000 chars (~6 k tokens) sits well above ordinary
 * reads and writes and well below the several-hundred-KB payloads that exhaust a
 * window in four calls. The job is to stop one turn's payloads from ending the
 * turn, not to trim work of ordinary size.
 */
export const TOOL_PAYLOAD_MAX_CHARS = 24_000;

/**
 * How many of the most recent tool-result STEPS survive at full size.
 *
 * Steps, not individual results: one step can read four files in parallel and
 * deliver four result parts in a single tool message. Counting parts would keep
 * three of those four and stub the rest, breaking the gather-then-act agent this
 * window exists to protect — the same mistake, in the other direction, that
 * exempting calls by position rather than by message would make.
 *
 * One step would be enough for the read-then-write agent in #2461, where each
 * result is consumed by the very next step. A small window also covers the agent
 * that gathers a few things before acting on them. Beyond that the model is
 * working from what it has already concluded, not from the raw bytes.
 */
export const KEEP_RECENT_RESULT_STEPS = 3;

/** Marker key for a capped payload. Kept greppable in provider logs. */
const ELIDED_KEY = '__payload_elided';

/** The phrase every stub carries; isElided recognises a stub by it. */
const ELIDED_MARKER = 'elided to keep this turn inside the context window';

const elided = (what: string, originalChars: number, stillAvailable: string) =>
  `${what} (${originalChars} characters) ${ELIDED_MARKER}. ` +
  `This call already ran; ${stillAvailable}`;

const argumentsStub = (chars: number) =>
  elided('Arguments', chars, 'its result appears in the transcript.');

/**
 * `resultStub`'s advice differs for WRITE tools: "call it again" is correct for a
 * read whose bytes just need re-fetching, but for a write it tells the model to
 * re-apply a mutation that already happened — e.g. `replace_lines` re-run against
 * line numbers the first call already shifted double-applies the edit. Reuses
 * `WRITE_TOOLS` (the same set `tool-filtering.ts` strips in read-only mode)
 * rather than keeping a second list that can drift from it.
 *
 * `isError` further splits the WRITE branch: an `error-text`/`error-json`
 * output means the call FAILED, so "already succeeded" would tell the model a
 * failed mutation landed — the opposite of the earlier double-apply bug, and
 * just as wrong. A failed write gets neutral wording instead: the outcome is
 * unknown from here, so re-check current state rather than assume either
 * success or safety-to-retry. Read-tool errors are unaffected — "call it
 * again" was never wrong for those; retrying a failed read is exactly right.
 */
const resultStub = (chars: number, toolName: string, isError: boolean, skill?: string) => {
  if (skill !== undefined) {
    return elided(
      'Skill instructions',
      chars,
      `unless they appear elsewhere in the conversation, call ${SKILL_TOOL_NAME}("${skill}") again before continuing work in that area.`,
    );
  }
  if (!WRITE_TOOLS.has(toolName)) {
    return elided('Result', chars, 'call it again with the same arguments if you still need it.');
  }
  return isError
    ? elided('Result', chars, 'the outcome (possibly a failure) was elided — check current state before deciding whether to retry; do not assume it succeeded.')
    : elided('Result', chars, 'this call already succeeded and must NOT be re-run — read the page again if you need its current content.');
};

// Narrow to the SDK's own part types, not to a structural stand-in. A predicate
// like `part is { type: string; output?: unknown }` looks equivalent but is not:
// every member of the content union satisfies `{ type: string }`, so TypeScript
// keeps them all and `part.output` fails on TextPart.
const hasType = (part: unknown, type: string): boolean =>
  typeof part === 'object' && part !== null && (part as { type?: unknown }).type === type;

const isToolCallPart = (part: unknown): part is ToolCallPart => hasType(part, 'tool-call');

const isToolResultPart = (part: unknown): part is ToolResultPart => hasType(part, 'tool-result');

/**
 * The dispatcher tool name search-exposure mode routes non-core tools through.
 * A call/result pair with this `toolName` carries the REAL tool name nested in
 * the call's `input.tool_name`, not in `toolName` itself — see
 * `execute-tool.ts`. Reused here, not duplicated: a second string literal is
 * exactly the kind of drift the source-scan guard test exists to catch.
 */
const DISPATCHER_TOOL_NAME = 'execute_tool';

/**
 * The tool name a result should be judged by for the write-vs-read stub
 * choice — resolving THROUGH `execute_tool` to the nested `tool_name` the
 * model actually invoked, because `WRITE_TOOLS.has('execute_tool')` is always
 * false regardless of what ran. Without this, a write dispatched in
 * search-exposure mode (`toolExposureMode: 'search'`) is judged as a read: a
 * stale `replace_lines` result routed through the dispatcher would get "call
 * it again" advice that double-applies the edit — the exact bug this file's
 * write-aware stub exists to prevent, just one call-shape away.
 *
 * Reads the nested name off the PAIRED tool-CALL (matched by `toolCallId`),
 * never off the result: a result carries no `tool_name` field of its own.
 */
function effectiveToolName(part: ToolResultPart, callInputByCallId: Map<string, unknown>): string {
  if (part.toolName !== DISPATCHER_TOOL_NAME) return part.toolName;
  const input = callInputByCallId.get(part.toolCallId);
  const nested = input !== null && typeof input === 'object'
    ? (input as { tool_name?: unknown }).tool_name
    : undefined;
  return typeof nested === 'string' ? nested : part.toolName;
}

/** Serialized size of a value, or null when it has none to measure. */
function sizeOf(value: unknown): number | null {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? null : serialized.length;
}

/**
 * Replace an argument payload with a stub object.
 *
 * Stays an OBJECT rather than becoming a string: providers model tool arguments
 * as a JSON object, and handing one a bare string on replay is a shape change the
 * call/result pairing does not survive everywhere.
 */
const cappedInput = (chars: number, toolName: string, input: unknown): Record<string, string> => {
  // Keep the `execute_tool` dispatcher's target: `effectiveToolName` reads it off this input to
  // pick the write-aware result stub, and a later cut of the same messages must still find it.
  const nested = toolName === DISPATCHER_TOOL_NAME && input !== null && typeof input === 'object'
    ? (input as { tool_name?: unknown }).tool_name
    : undefined;
  return {
    ...(typeof nested === 'string' ? { tool_name: nested } : {}),
    [ELIDED_KEY]: argumentsStub(chars),
  };
};

/**
 * Whether a payload is already a stub. The overflow cut re-cuts the messages it already cut on
 * every later step, and stubbing a stub would replace its wording — for a write, possibly with
 * read-tool advice to run it again.
 */
const isElided = (value: unknown): boolean =>
  typeof value === 'string'
    ? value.includes(ELIDED_MARKER)
    : value !== null && typeof value === 'object' && ELIDED_KEY in value;

/**
 * Replace a result payload with a stub, preserving the output's own `type`.
 *
 * The type is load-bearing — `error-text` tells the provider the tool failed, and
 * rewriting it to `text` would silently turn a failure into a success. So only
 * the value is replaced, in whichever shape that type declares.
 *
 * Two output types are deliberately left alone:
 *
 * - `execution-denied` carries no value at all, so there is nothing to cap.
 * - `content` is the multimodal array read_page returns to a vision-capable
 *   model, and its bulk is base64 image bytes.
 *
 *   Measured, so the gap is stated exactly rather than vaguely: this only
 *   escapes the cap when read_page is dispatched as a TOP-LEVEL tool, because
 *   `type: 'content'` comes from read_page's own toModelOutput. Through
 *   `execute_tool` — search-exposure mode, where a high-volume agent lives — the
 *   image arrives as an ordinary JSON output and IS capped: a loop of ~0.5 MB
 *   screenshots flattens at the retention window (1.53 MB over 8 steps) instead
 *   of growing 0.51 MB per step to 3.56 MB.
 *
 *   The remaining top-level path is not stubbed by size here: a stub is not a
 *   substitute for an image the way it is for text the model can simply read
 *   again. Media gets its own rule instead, budgetToolResultMedia (applied at
 *   the top of capStepToolPayloads): only the newest few media-bearing results
 *   keep their images and files, within a total budget, and older ones keep
 *   their text plus a note to call the tool again.
 */
function cappedOutput(
  output: ToolResultOutput,
  maxChars: number,
  toolName: string,
): ToolResultOutput | null {
  switch (output.type) {
    case 'text':
    case 'error-text': {
      const chars = sizeOf(output.value);
      if (chars === null || chars <= maxChars || isElided(output.value)) return null;
      // `toolName` is the tool that really ran (effectiveToolName), so no input is needed here.
      const skill = skillLoad(toolName, undefined, output.value)?.name;
      return { ...output, value: resultStub(chars, toolName, output.type === 'error-text', skill) };
    }
    case 'json':
    case 'error-json': {
      const chars = sizeOf(output.value);
      if (chars === null || chars <= maxChars || isElided(output.value)) return null;
      return { ...output, value: { [ELIDED_KEY]: resultStub(chars, toolName, output.type === 'error-json') } };
    }
    default:
      return null;
  }
}

/** Positions (`messageIndex:partIndex`) of every part matching `predicate`, in order. */
function positionsOf(
  messages: ModelMessage[],
  predicate: (part: unknown) => boolean
): string[] {
  const positions: string[] = [];
  messages.forEach((message, messageIdx) => {
    if (!Array.isArray(message.content)) return;
    message.content.forEach((part, partIdx) => {
      if (predicate(part)) positions.push(`${messageIdx}:${partIdx}`);
    });
  });
  return positions;
}

/**
 * Positions (`messageIndex:partIndex`) of the newest load of each skill. A result carries no
 * input, so a dispatched load is recognised by its call: the latest one before it with the
 * same id.
 */
export function newestSkillLoadPositions(messages: ModelMessage[]): string[] {
  const loads: Array<[SkillLoad, string]> = [];
  const callInputByCallId = new Map<string, unknown>();
  messages.forEach((message, messageIdx) => {
    if (!Array.isArray(message.content)) return;
    message.content.forEach((part, partIdx) => {
      if (isToolCallPart(part)) callInputByCallId.set(part.toolCallId, part.input);
      if (!isToolResultPart(part) || part.output.type !== 'text') return;
      const load = skillLoad(effectiveToolName(part, callInputByCallId), undefined, part.output.value);
      if (load) loads.push([load, `${messageIdx}:${partIdx}`]);
    });
  });
  return newestSkillLoads(loads);
}

/**
 * Return a NEW message array in which oversized tool payloads from
 * already-executed steps are replaced by stubs, except the newest load of each
 * skill. Pure: never mutates its input, and returns the original array
 * reference when nothing needed capping.
 *
 * Byte stability: the cap is a pure function of the payload, a fixed threshold,
 * and a fixed retention window, so a payload that has been capped once caps
 * identically on every later step. Each oversized payload changes bytes exactly
 * once — when it falls out of the retention window, or, for a skill load, when a
 * newer load of the same skill supersedes it — which is the same
 * forward-only class of change the chunk-aligned elision boundary already makes,
 * and a far cheaper one than losing the turn.
 */
export function capStepToolPayloads(
  input: ModelMessage[],
  maxChars: number = TOOL_PAYLOAD_MAX_CHARS,
): ModelMessage[] {
  // Media first: older images and files leave the transcript before sizes are judged.
  const messages = budgetToolResultMedia(input);
  // Exempt the newest step's calls and the newest few results. Positions, not
  // identity: the same part object can legitimately appear more than once in a
  // history assembled from shared parts.
  //
  // Calls are exempted by MESSAGE, not by count: one step can issue several tool
  // calls in parallel, and they all land in a single assistant message. Taking
  // the last position would keep one of them and cap its siblings, which is an
  // arbitrary line to draw through a single step.
  const messageOf = (position: string) => position.split(':')[0];

  const callPositions = positionsOf(messages, isToolCallPart);
  const newestCallMessage = callPositions.at(-1) && messageOf(callPositions.at(-1)!);

  // Results are exempted by MESSAGE too, for the same reason as calls: a step
  // that read four files in parallel delivers four result parts in one tool
  // message, and keeping the last three PARTS would stub one of them — breaking
  // exactly the gather-then-act agent the window exists to protect.
  const resultPositions = positionsOf(messages, isToolResultPart);
  const resultMessages = [...new Set(resultPositions.map(messageOf))];
  const keptResultMessages = new Set(resultMessages.slice(-KEEP_RECENT_RESULT_STEPS));

  const exempt = new Set([
    ...callPositions.filter((position) => messageOf(position) === newestCallMessage),
    ...resultPositions.filter((position) => keptResultMessages.has(messageOf(position))),
    ...newestSkillLoadPositions(messages),
  ]);

  return capPayloads(messages, maxChars, exempt);
}

/**
 * Replace every tool payload in these messages larger than `minChars` with its stub — no
 * retention window. The forced overflow cut (context-overflow-trim.ts) uses it on the steps
 * it has chosen to give up, so they carry the same write-aware stub wording as the per-step cap.
 */
export function stubToolPayloads(messages: ModelMessage[], minChars: number): ModelMessage[] {
  return capPayloads(messages, minChars, new Set());
}

/** Shared core: cap every payload over `maxChars` except those at an `exempt` position. */
function capPayloads(messages: ModelMessage[], maxChars: number, exempt: Set<string>): ModelMessage[] {
  // toolCallId -> that call's input, so a result routed through the
  // `execute_tool` dispatcher can be judged by the tool it actually ran
  // (`effectiveToolName`) instead of by the dispatcher's own name.
  const callInputByCallId = new Map<string, unknown>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (isToolCallPart(part)) callInputByCallId.set(part.toolCallId, part.input);
    }
  }

  let didCap = false;

  const result = messages.map((message, messageIdx) => {
    if (!Array.isArray(message.content)) return message;

    let messageChanged = false;
    const content = message.content.map((part, partIdx) => {
      if (exempt.has(`${messageIdx}:${partIdx}`)) return part;

      if (isToolCallPart(part)) {
        if (part.input === undefined || isElided(part.input)) return part;
        const chars = sizeOf(part.input);
        if (chars === null || chars <= maxChars) return part;
        messageChanged = true;
        didCap = true;
        return { ...part, input: cappedInput(chars, part.toolName, part.input) };
      }

      if (isToolResultPart(part)) {
        // The size check lives inside cappedOutput, with the switch that knows
        // which shape this output's `value` actually has.
        const capped = cappedOutput(part.output, maxChars, effectiveToolName(part, callInputByCallId));
        if (capped === null) return part;
        messageChanged = true;
        didCap = true;
        return { ...part, output: capped };
      }

      return part;
    });

    return messageChanged ? { ...message, content } : message;
  });

  return didCap ? (result as ModelMessage[]) : messages;
}
