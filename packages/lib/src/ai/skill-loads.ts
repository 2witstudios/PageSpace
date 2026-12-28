/**
 * Which tool calls loaded a skill, and which of those loads is the one in force.
 *
 * A `load_skill` result is not ordinary tool output: the newest load of each skill is the
 * agent's active instructions. Everything that shortens a transcript (capToolResultSize,
 * trimTailSteps, and in apps/web capStepToolPayloads and trimModelMessagesToBudget) must
 * agree on what a load is, so the rule lives here.
 *
 * No `ai`-package dependency and no message shapes: each caller walks its own dialect and
 * passes in tool names, inputs and outputs. Pure.
 */

export const SKILL_TOOL_NAME = 'load_skill';

/** The generic dispatcher: its input names the real tool, `{ tool_name, parameters }`. */
const DISPATCHER_TOOL_NAME = 'execute_tool';

const field = (value: unknown, key: string): unknown =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;

const isDispatchedLoad = (toolName: string | undefined, input: unknown): boolean =>
  toolName === DISPATCHER_TOOL_NAME && field(input, 'tool_name') === SKILL_TOOL_NAME;

/** The name a load_skill call asks for, called directly or through execute_tool; undefined for any other call. */
export function requestedSkillName(toolName: string | undefined, input: unknown): string | undefined {
  const args =
    toolName === SKILL_TOOL_NAME ? input
    : isDispatchedLoad(toolName, input) ? field(input, 'parameters')
    : undefined;
  const name = field(args, 'name');
  return typeof name === 'string' ? name : undefined;
}

/** How a successful load opens (buildSkillLoadResult in apps/web). */
const SKILL_HEADER = /^<skill_instructions name="([^"\n]+)">/;

/**
 * The skill whose instructions this tool result holds, or undefined.
 *
 * Both must hold: the call ran load_skill, and the result opens as skill instructions. The
 * first keeps out another tool's output that merely contains such text; the second keeps out
 * a failed load, which must not count as newer than the instructions still in force.
 */
export function loadedSkillName(toolName: string | undefined, input: unknown, output: unknown): string | undefined {
  const ranLoadSkill = toolName === SKILL_TOOL_NAME || isDispatchedLoad(toolName, input);
  return ranLoadSkill && typeof output === 'string' ? SKILL_HEADER.exec(output)?.[1] : undefined;
}

/** Of `[skill name, position]` pairs in transcript order, the last position of each skill, oldest first. */
export function newestSkillLoads<Position>(loads: Iterable<readonly [string, Position]>): Position[] {
  const newest = new Map<string, Position>();
  for (const [name, position] of loads) {
    // Re-inserted, so the map's order is that of the newest loads.
    newest.delete(name);
    newest.set(name, position);
  }
  return [...newest.values()];
}
