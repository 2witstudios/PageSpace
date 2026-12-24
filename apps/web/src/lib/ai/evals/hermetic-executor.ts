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

/**
 * What a fixture match can depend on besides the call's own arguments: files
 * written earlier in the run, the latest call to each tool, and the regex
 * groups a `$match` captured (for `{{match.N}}` in the output).
 */
interface MatchState {
  files: ReadonlyMap<string, string>;
  lastCall: ReadonlyMap<string, unknown>;
}

/** Sandbox paths compared from the root: `/workspace/x`, `./x` and `x` are one file. */
const normalizePath = (path: string): string => path.replace(/^\/workspace\//, '').replace(/^\.\//, '');

const isMatcher = (value: unknown, key: '$match' | '$written'): value is Record<string, unknown> =>
  isRecord(value) && Object.keys(value).length === 1 && key in value;

/**
 * Every fixture argument is present in the call with an equal value (objects
 * compared recursively). Two matcher values stand in for a literal:
 * `{"$match": "<regex>"}` tests a string argument, and `{"$written": true}`
 * accepts a path written earlier in this run. A top-level `$after: {tool,
 * input}` requires the most recent call to `tool` to match `input`.
 * Returns the `$match` groups (first matcher wins), or null for no match.
 */
function matchArgs(call: unknown, fixture: unknown, state: MatchState, groups: string[] = []): string[] | null {
  if (isMatcher(fixture, '$match')) {
    if (typeof call !== 'string') return null;
    const m = new RegExp(String(fixture.$match)).exec(call);
    if (!m) return null;
    return groups.length ? groups : [...m];
  }
  if (isMatcher(fixture, '$written')) {
    return typeof call === 'string' && state.files.has(normalizePath(call)) ? groups : null;
  }
  if (isRecord(fixture)) {
    if (!isRecord(call)) return null;
    let acc: string[] | null = groups;
    for (const [k, v] of Object.entries(fixture)) {
      if (k === '$after' && isRecord(v)) {
        const prior = state.lastCall.get(String(v.tool));
        acc = prior === undefined ? null : matchArgs(prior, v.input ?? {}, state, acc);
      } else {
        acc = matchArgs(call[k], v, state, acc);
      }
      if (!acc) return null;
    }
    return acc;
  }
  return stableJson(call) === stableJson(fixture) ? groups : null;
}

const argCount = (value: unknown): number => {
  if (isMatcher(value, '$match') || isMatcher(value, '$written')) return 0;
  return isRecord(value) ? Object.values(value).reduce<number>((n, v) => n + 1 + argCount(v), 0) : 0;
};

const TEMPLATE = /\{\{\s*(?:(bytes|file)\s+)?(input\.[A-Za-z0-9_]+|match\.\d+)\s*\}\}/g;

/**
 * Fill a fixture's output from the call: `{{input.KEY}}`, `{{bytes input.KEY}}`
 * (UTF-8 length), `{{file input.KEY}}` (what was written at that path) and
 * `{{match.N}}`. A string that is exactly one template keeps the value's type,
 * so `"bytesWritten": "{{bytes input.content}}"` is a number.
 */
function fillTemplates(output: unknown, input: unknown, groups: readonly string[], files: ReadonlyMap<string, string>): unknown {
  const resolve = (fn: string | undefined, ref: string): unknown => {
    const raw = ref.startsWith('match.') ? groups[Number(ref.slice(6))] ?? '' : isRecord(input) ? input[ref.slice(6)] : undefined;
    if (fn === 'bytes') return typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : 0;
    if (fn === 'file') return typeof raw === 'string' ? files.get(normalizePath(raw)) ?? '' : '';
    return raw ?? '';
  };
  if (typeof output === 'string') {
    const whole = /^\{\{\s*(?:(bytes|file)\s+)?(input\.[A-Za-z0-9_]+|match\.\d+)\s*\}\}$/.exec(output);
    if (whole) return resolve(whole[1], whole[2]);
    return output.replace(TEMPLATE, (_, fn: string | undefined, ref: string) => String(resolve(fn, ref)));
  }
  if (Array.isArray(output)) return output.map((v) => fillTemplates(v, input, groups, files));
  if (isRecord(output)) return Object.fromEntries(Object.entries(output).map(([k, v]) => [k, fillTemplates(v, input, groups, files)]));
  return output;
}

/**
 * The scenario executor: same tool name, and the call's arguments include every
 * argument the fixture names. Among matches the most specific fixture (most
 * arguments) wins, ties going to the one listed first. Repeated fixtures for the
 * same tool and arguments answer successive calls in order, the last repeating.
 * No match is an explicit
 * NoFixtureError, never a stub. Calls through execute_tool arrive here under
 * the deferred tool's own name.
 *
 * So a scenario can answer what the agent actually ran instead of one canned
 * result for every command, fixtures may use `$match`, `$written` and `$after`
 * (see matchArgs) and output templates (see fillTemplates). A `writeFile`
 * call's content is remembered for `$written` and `{{file ...}}`, as are the
 * files a fixture's output lists under `$files` (keys templated, e.g.
 * `{"$files": {"{{match.1}}": "..."}}` for a redirect target).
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
  const files = new Map<string, string>();
  const lastCall = new Map<string, unknown>();
  const stats: Required<ExecutorStats> = { exact: 0, similar: 0, stub: 0, missing: 0 };
  return {
    stats: () => ({ ...stats }),
    execute: ({ toolName, input }) => {
      const state: MatchState = { files, lastCall };
      let captured: string[] = [];
      const hit = ranked.find(({ seq }) => {
        if (seq[0].toolName !== toolName) return false;
        const m = matchArgs(input, seq[0].input ?? {}, state);
        if (m) captured = m;
        return m !== null;
      });
      lastCall.set(toolName, input);
      if (toolName === 'writeFile' && isRecord(input) && typeof input.path === 'string' && typeof input.content === 'string') {
        files.set(normalizePath(input.path), input.content);
      }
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
      const filled = fillTemplates(f.output, input, captured, files);
      // `$files` declares what the command wrote (a script's report, a
      // redirect): recorded for `$written` / `{{file ...}}`, never returned.
      if (!isRecord(filled) || !isRecord(filled.$files)) return filled;
      const { $files: written, ...result } = filled;
      for (const [path, content] of Object.entries(written)) {
        const filledPath = fillTemplates(path, input, captured, files);
        if (typeof filledPath === 'string' && filledPath && typeof content === 'string') files.set(normalizePath(filledPath), content);
      }
      return result;
    },
  };
}
