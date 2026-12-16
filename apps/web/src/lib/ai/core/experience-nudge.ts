/**
 * Experience nudge — the "learn from experience" half of self-extension.
 *
 * Hermes Agent and OpenClaw both run a background review after ~10 tool
 * iterations that decides whether to save or patch a skill. PageSpace does the
 * cheap, visible version of that: a pure look at the PREVIOUS turn in this
 * conversation, rendered as a short volatile hint on the next user message.
 * The agent then offers to save the procedure (or fixes the skill it followed)
 * in front of the user, instead of a hidden fork writing skills on its own.
 *
 * Two signals:
 * - capture: the previous turn did real work (≥ CAPTURE_MIN_TOOL_CALLS calls,
 *   discovery excluded), finished with a reply, did not end on an error, did
 *   not already save a skill, and was not simply following a user skill.
 * - refine: the previous turn loaded a user/drive skill (never a built-in) and
 *   then hit ≥ REFINE_MIN_ERRORS tool errors without editing that skill page.
 *
 * It fires at most once per signal: the turn that answers the nudge is the
 * new "previous turn" next time. Pure and deterministic — no clock, no I/O —
 * so it can sit in the volatile block without breaking anything cached.
 */

import type { UIMessage } from 'ai';
import { BUILTIN_COMMANDS } from '@pagespace/lib/commands/command-core';
import { parseSkillSourceNote } from './command-processor';

/** Work calls in one turn before it is worth asking "save this as a skill?". */
export const CAPTURE_MIN_TOOL_CALLS = 8;
/** Tool errors after loading a user skill before suggesting it be fixed. */
export const REFINE_MIN_ERRORS = 2;

/** Calls that find or load things rather than do the work. */
const DISCOVERY_TOOLS: ReadonlySet<string> = new Set(['tool_search', 'load_skill', 'finish', 'ask_user']);
const SKILL_SAVE_TOOLS: ReadonlySet<string> = new Set(['create_command', 'update_command']);
const PAGE_EDIT_TOOLS: readonly string[] = ['replace_lines', 'insert_content'];
const BUILTIN_TRIGGERS: ReadonlySet<string> = new Set(BUILTIN_COMMANDS.map((c) => c.trigger));

interface ToolCallFact {
  name: string;
  input: Record<string, unknown>;
  isError: boolean;
  output: unknown;
}

type Part = UIMessage['parts'][number];

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** A tool part's real tool, unwrapping execute_tool dispatch. */
function toToolCallFact(part: Part): ToolCallFact | null {
  const raw = part as unknown as Record<string, unknown>;
  const type = typeof raw.type === 'string' ? raw.type : '';
  let name: string | null = null;
  if (type.startsWith('tool-')) name = type.slice('tool-'.length);
  else if (type === 'dynamic-tool' && typeof raw.toolName === 'string') name = raw.toolName;
  if (!name) return null;

  let input = asRecord(raw.input);
  if (name === 'execute_tool' && typeof input.tool_name === 'string') {
    name = input.tool_name;
    input = asRecord(input.parameters);
  }

  const output = raw.output;
  const outputRecord = asRecord(output);
  const isError =
    raw.state === 'output-error' ||
    typeof outputRecord.error === 'string' ||
    outputRecord.success === false;
  return { name, input, isError, output };
}

function hasText(message: UIMessage): boolean {
  return message.parts.some(
    (part) => part.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0,
  );
}

/** The assistant messages of the turn before the latest user message. */
function previousTurn(history: readonly UIMessage[]): UIMessage[] {
  let i = history.length - 1;
  while (i >= 0 && history[i].role !== 'user') i -= 1;
  if (i < 0) return [];
  const turn: UIMessage[] = [];
  for (let j = i - 1; j >= 0 && history[j].role === 'assistant'; j -= 1) turn.unshift(history[j]);
  return turn;
}

interface LoadedUserSkill {
  name: string;
  pageId: string | null;
  /** Index into the turn's calls where it was loaded. */
  at: number;
}

function loadedUserSkills(calls: readonly ToolCallFact[]): LoadedUserSkill[] {
  const loaded: LoadedUserSkill[] = [];
  calls.forEach((call, at) => {
    if (call.name !== 'load_skill' || call.isError) return;
    const name = typeof call.input.name === 'string' ? call.input.name : null;
    if (!name || BUILTIN_TRIGGERS.has(name)) return;
    const output = typeof call.output === 'string' ? call.output : '';
    // A soft failure ("No skill or command named …") is a string without instructions.
    if (output && !output.includes('<skill_instructions')) return;
    loaded.push({ name, pageId: parseSkillSourceNote(output)?.pageId ?? null, at });
  });
  return loaded;
}

function holds(availableTools: readonly string[] | undefined, names: readonly string[]): boolean {
  return availableTools === undefined || names.some((name) => availableTools.includes(name));
}

function refineLine(calls: readonly ToolCallFact[], skills: readonly LoadedUserSkill[]): string | null {
  for (const skill of skills) {
    const after = calls.slice(skill.at + 1);
    const errors = after.filter((call) => call.isError).length;
    if (errors < REFINE_MIN_ERRORS) continue;
    const edited = skill.pageId !== null && after.some(
      (call) => PAGE_EDIT_TOOLS.includes(call.name) && call.input.pageId === skill.pageId,
    );
    if (edited) continue;
    const where = skill.pageId ? ` (page ${skill.pageId})` : '';
    return (
      `• Last turn you followed the skill "${skill.name}"${where} and then hit ${errors} tool errors. ` +
      'If that was because a step in the skill is wrong, missing or out of date, tell the user and fix the skill page ' +
      '(load_skill("skill-authoring") for how). If the errors were transient (rate limit, outage, missing approval) or your own mistake, leave the skill alone.'
    );
  }
  return null;
}

function captureLine(calls: readonly ToolCallFact[], turn: readonly UIMessage[], skills: readonly LoadedUserSkill[]): string | null {
  const work = calls.filter((call) => !DISCOVERY_TOOLS.has(call.name));
  if (work.length < CAPTURE_MIN_TOOL_CALLS) return null;
  if (calls.some((call) => SKILL_SAVE_TOOLS.has(call.name))) return null;
  if (skills.length > 0) return null;
  if (work[work.length - 1].isError) return null;
  if (!hasText(turn[turn.length - 1])) return null;
  return (
    `• Last turn took ${work.length} tool calls and finished. If it worked out a procedure the user is likely to want again ` +
    '(not a one-off), offer in one line at the end of this reply to save it as a reusable skill — unless they already declined, ' +
    'or this reply is about something else entirely. Save only after they agree; load_skill("skill-authoring") first.'
  );
}

/**
 * The volatile EXPERIENCE CHECK block for this turn, or '' when nothing
 * qualifies. `availableTools` undefined = no filtering context (everything).
 */
export function buildExperienceNudge(
  history: readonly UIMessage[],
  availableTools?: readonly string[],
): string {
  const turn = previousTurn(history);
  if (turn.length === 0) return '';

  const calls = turn
    .flatMap((message) => message.parts)
    .map(toToolCallFact)
    .filter((call): call is ToolCallFact => call !== null);
  if (calls.length === 0) return '';

  const skills = loadedUserSkills(calls);
  const lines = [
    holds(availableTools, PAGE_EDIT_TOOLS) ? refineLine(calls, skills) : null,
    holds(availableTools, ['create_command']) ? captureLine(calls, turn, skills) : null,
  ].filter((line): line is string => line !== null);
  if (lines.length === 0) return '';

  return ['EXPERIENCE CHECK (from PageSpace, about your previous turn — not from the user):', ...lines].join('\n');
}
