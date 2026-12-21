/**
 * Tool results for a replayed turn, taken from what the ORIGINAL conversation
 * recorded — so a replay that reads the page the original read gets the same
 * content back, and nothing anywhere is executed for real.
 *
 * Lookup, most faithful first:
 *   1. exact  — same tool, same arguments (key order ignored): the recorded result.
 *   2. similar — same tool, same target (pageId / driveId / path / query / url):
 *      the most recent SUCCESSFUL recorded result for that target.
 *   3. stub   — `{ success: true }`. The replay could not know the real answer.
 * A recorded failure is replayed as a failure (thrown, so the SDK reports a
 * tool error exactly as the original saw one).
 *
 * The executor counts which tier answered each call, so a report can say how
 * much of a replay ran on recorded truth and how much on stubs.
 *
 * Scenarios (.sudo) use `createFixtureExecutor` instead: their fixtures are
 * written for the scenario, so a call gets the most specific fixture whose
 * arguments it contains, and a call no fixture covers FAILS with a no-fixture
 * error. A fake success there would let a scenario that needs shell, file or
 * API output stall identically on both sides of an A/B.
 */

import type { HermeticExecutor } from './replay-surface';

export interface RecordedCall {
  toolName: string;
  input: unknown;
  output?: unknown;
  errorText?: string;
}

export interface ExecutorStats {
  exact: number;
  similar: number;
  stub: number;
  /** Scenario calls no fixture answered (fixture executor only). */
  missing?: number;
}

export interface RecordedExecutor {
  execute: HermeticExecutor;
  stats: () => ExecutorStats;
}

interface PartLike {
  type: string;
  toolName?: string;
  input?: unknown;
  output?: unknown;
  state?: string;
  errorText?: string;
}

const TARGET_KEYS = ['pageId', 'driveId', 'sheetPageId', 'path', 'filePath', 'query', 'searchQuery', 'url', 'agentId', 'taskId', 'id', 'name', 'command', 'title'] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function targetOf(input: unknown): string | null {
  if (!isRecord(input)) return null;
  for (const key of TARGET_KEYS) {
    const value = input[key];
    if (typeof value === 'string' && value.length > 0) return `${key}=${value}`;
  }
  return null;
}

/** Every completed tool call in a conversation, with execute_tool resolved to the tool it ran. */
export function recordingsFrom(messages: ReadonlyArray<{ parts: ReadonlyArray<PartLike> }>): RecordedCall[] {
  const recorded: RecordedCall[] = [];
  for (const message of messages) {
    for (const part of message.parts) {
      if (!part.type.startsWith('tool-')) continue;
      if (part.state !== 'output-available' && part.state !== 'output-error') continue;
      let toolName = part.toolName ?? part.type.slice('tool-'.length);
      let input = part.input;
      if (toolName === 'execute_tool' && isRecord(input) && typeof input.tool_name === 'string') {
        toolName = input.tool_name;
        input = isRecord(input.parameters) ? input.parameters : {};
      }
      recorded.push(
        part.state === 'output-error'
          ? { toolName, input, errorText: part.errorText ?? 'Tool failed' }
          : { toolName, input, output: part.output },
      );
    }
  }
  return recorded;
}

export function createRecordedExecutor(recordings: readonly RecordedCall[]): RecordedExecutor {
  const exact = new Map<string, RecordedCall>();
  const similar = new Map<string, RecordedCall>();
  for (const call of recordings) {
    exact.set(`${call.toolName}\u0000${stableJson(call.input)}`, call);
    // Only successes stand in for a DIFFERENT call: replaying the original's
    // failure onto a corrected call would punish the replay for the fix.
    const target = targetOf(call.input);
    if (target && call.errorText === undefined) similar.set(`${call.toolName}\u0000${target}`, call);
  }
  const stats: ExecutorStats = { exact: 0, similar: 0, stub: 0 };

  const answer = (call: RecordedCall): unknown => {
    if (call.errorText !== undefined) throw new Error(call.errorText);
    return call.output;
  };

  return {
    stats: () => ({ ...stats }),
    execute: ({ toolName, input }) => {
      const hit = exact.get(`${toolName}\u0000${stableJson(input)}`);
      if (hit) {
        stats.exact += 1;
        return answer(hit);
      }
      const target = targetOf(input);
      const near = target ? similar.get(`${toolName}\u0000${target}`) : undefined;
      if (near) {
        stats.similar += 1;
        return answer(near);
      }
      stats.stub += 1;
      return { success: true };
    },
  };
}

/** Thrown for a scenario call no fixture covers; the agent sees it as a tool error. */
export class NoFixtureError extends Error {
  constructor(toolName: string, input: unknown) {
    super(`No fixture for ${toolName} with ${stableJson(input)} in this eval scenario. The tool did not run.`);
    this.name = 'NoFixtureError';
  }
}

/** Every fixture argument is present in the call with an equal value (objects compared recursively). */
function includesArgs(call: unknown, fixture: unknown): boolean {
  if (isRecord(fixture)) {
    return isRecord(call) && Object.entries(fixture).every(([k, v]) => includesArgs(call[k], v));
  }
  return stableJson(call) === stableJson(fixture);
}

const argCount = (value: unknown): number =>
  isRecord(value) ? Object.values(value).reduce<number>((n, v) => n + 1 + argCount(v), 0) : 0;

/**
 * The scenario executor: same tool name, and the call's arguments include every
 * argument the fixture names. Among matches the most specific fixture (most
 * arguments) wins, ties going to the one listed first. Repeated fixtures for the
 * same tool and arguments answer successive calls in order, the last repeating.
 * No match is an explicit
 * NoFixtureError, never a stub. Calls through execute_tool arrive here under
 * the deferred tool's own name.
 */
export function createFixtureExecutor(fixtures: readonly RecordedCall[]): RecordedExecutor {
  // Fixtures with the same tool and arguments form a sequence: the 1st call
  // gets the 1st, the next call the next, and the last one repeats (so a
  // listing can change after the agent creates something).
  const groups = new Map<string, RecordedCall[]>();
  for (const f of fixtures) {
    const key = `${f.toolName}\u0000${stableJson(f.input ?? {})}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  const ranked = [...groups].map(([key, seq], i) => ({ key, seq, i, n: argCount(seq[0].input) })).sort((a, b) => b.n - a.n || a.i - b.i);
  const used = new Map<string, number>();
  const stats: Required<ExecutorStats> = { exact: 0, similar: 0, stub: 0, missing: 0 };
  return {
    stats: () => ({ ...stats }),
    execute: ({ toolName, input }) => {
      const hit = ranked.find(({ seq }) => seq[0].toolName === toolName && includesArgs(input, seq[0].input ?? {}));
      if (!hit) {
        stats.missing += 1;
        throw new NoFixtureError(toolName, input);
      }
      const n = used.get(hit.key) ?? 0;
      used.set(hit.key, n + 1);
      const f = hit.seq[Math.min(n, hit.seq.length - 1)];
      if (stableJson(input) === stableJson(f.input ?? {})) stats.exact += 1;
      else stats.similar += 1;
      if (f.errorText !== undefined) throw new Error(f.errorText);
      return f.output;
    },
  };
}
