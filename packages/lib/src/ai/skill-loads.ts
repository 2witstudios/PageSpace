/**
 * Which tool results hold a skill's instructions, and which of them is in force.
 *
 * A `load_skill` result is not ordinary tool output: the newest load of each skill is the
 * agent's active instructions. Everything that shortens a transcript (capToolResultSize,
 * trimTailSteps, elideStaleToolOutputs, and in apps/web capStepToolPayloads,
 * trimModelMessagesToBudget), the skill router, and the notice of what was lost must agree on
 * what a load is, so the rule lives here:
 *
 * - Only a successful load counts. A failed one is ordinary tool output, and never replaces
 *   an earlier success (#3539). So a load is judged by its result, never by its call.
 * - A load whose text was since replaced by a stub is no longer a load. One that was cut
 *   short still is, but it does not hold the instructions and never replaces a whole one.
 *
 * No `ai`-package dependency, and pure. `skillLoadsIn` walks both UI-message dialects;
 * apps/web walks model messages itself.
 */

export const SKILL_TOOL_NAME = 'load_skill';

/** The generic dispatcher: its input names the real tool, `{ tool_name, parameters }`. */
const DISPATCHER_TOOL_NAME = 'execute_tool';

const field = (value: unknown, key: string): unknown =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;

const isDispatchedLoad = (toolName: string | undefined, input: unknown): boolean =>
  toolName === DISPATCHER_TOOL_NAME && field(input, 'tool_name') === SKILL_TOOL_NAME;

/** How a successful load opens, and how its instructions end (buildSkillLoadResult in apps/web). */
const SKILL_HEADER = /^<skill_instructions name="([^"\n]+)">/;
const SKILL_END = '</skill_instructions>';

/** A tool result that opens as skill instructions. */
export interface SkillLoad {
  name: string;
  /** False when the result was cut before the instructions end. */
  whole: boolean;
}

/**
 * The skill load this tool result holds, or undefined.
 *
 * Both must hold: the call ran load_skill (directly or through execute_tool), and the result
 * opens as skill instructions. The first keeps out another tool's output that merely contains
 * such text; the second keeps out a failed load and a stub.
 */
export function skillLoad(toolName: string | undefined, input: unknown, output: unknown): SkillLoad | undefined {
  const ranLoadSkill = toolName === SKILL_TOOL_NAME || isDispatchedLoad(toolName, input);
  if (!ranLoadSkill || typeof output !== 'string') return undefined;
  const name = SKILL_HEADER.exec(output)?.[1];
  return name === undefined ? undefined : { name, whole: output.includes(SKILL_END) };
}

/**
 * Of `[load, position]` pairs in transcript order, the position of the load in force for each
 * skill, oldest first: the newest whole one. A skill with only cut loads left keeps the newest
 * of those, since it says how to load the skill again.
 */
export function newestSkillLoads<Position>(loads: Iterable<readonly [SkillLoad, Position]>): Position[] {
  const newest = new Map<string, { whole: boolean; position: Position }>();
  for (const [{ name, whole }, position] of loads) {
    if (!whole && newest.get(name)?.whole) continue;
    // Re-inserted, so the map's order is that of the newest loads.
    newest.delete(name);
    newest.set(name, { whole, position });
  }
  return [...newest.values()].map((load) => load.position);
}

/**
 * The fields of a UI-message part this module reads, in either dialect: SDK `tool-{name}`
 * parts (`input`/`output`) and canonical `tool-call`/`tool-result` pairs (`args`/`result`).
 */
interface UiMessagePart {
  type: string;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  input?: unknown;
  result?: unknown;
  output?: unknown;
}

/**
 * Every skill load in these messages with its position (`messageIndex:partIndex`), in order.
 * A canonical `tool-result` carries no input, so its call is found by `toolCallId`: the
 * latest one before it, since some providers reuse ids.
 */
export function skillLoadsIn(
  messages: ReadonlyArray<{ parts?: readonly UiMessagePart[] }>,
): Array<[SkillLoad, string]> {
  const loads: Array<[SkillLoad, string]> = [];
  const calls = new Map<string | undefined, UiMessagePart>();
  const loadIn = (part: UiMessagePart): SkillLoad | undefined => {
    if (part.type !== 'tool-result') return skillLoad(part.type.replace(/^tool-/, ''), part.input, part.output);
    const call = calls.get(part.toolCallId);
    const toolName = part.toolName ?? call?.toolName;
    return skillLoad(toolName, call?.toolName === toolName ? call?.args : undefined, part.result);
  };
  messages.forEach((message, messageIndex) => {
    message.parts?.forEach((part, partIndex) => {
      if (part.type === 'tool-call') calls.set(part.toolCallId, part);
      const load = loadIn(part);
      if (load) loads.push([load, `${messageIndex}:${partIndex}`]);
    });
  });
  return loads;
}

/** The skills whose instructions these messages hold whole. */
export function wholeSkillsIn(messages: Parameters<typeof skillLoadsIn>[0]): Set<string> {
  return new Set(skillLoadsIn(messages).flatMap(([load]) => (load.whole ? [load.name] : [])));
}

/**
 * The skills loaded somewhere in the full history and not held whole by what the model will
 * receive (`wholeSkillsIn` of it), in the order they were first loaded. A skill that only ever
 * failed to load was never lost.
 */
export function lostSkillsIn(
  history: Parameters<typeof skillLoadsIn>[0],
  received: ReadonlySet<string>,
): string[] {
  return [...new Set(skillLoadsIn(history).map(([load]) => load.name))].filter((name) => !received.has(name));
}
