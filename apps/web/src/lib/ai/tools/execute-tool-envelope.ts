/**
 * The `execute_tool` envelope — `{ tool_name, parameters }` — read forgivingly.
 *
 * An audit of 556 real agent conversations found the envelope itself, not the
 * tools behind it, was where deferred calls failed: `tool_name` nested inside
 * `parameters`, `name`/`arguments` borrowed from other agent harnesses,
 * `parameters` sent as a JSON string, the arguments flattened beside
 * `tool_name`, and 138 calls whose arguments never parsed at all — each one
 * answered with a redacted "An error occurred." that gave the model nothing to
 * change, so it sent the same call again.
 *
 * Two rules decide what is unwrapped here:
 *
 * - ONLY WHEN THE INTENT IS UNAMBIGUOUS. Every rewrite below has exactly one
 *   reading. Anything that does not is refused with an error that shows the
 *   shape to send instead. This never guesses at broken JSON: re-quoting a
 *   shell command could run a different command than the one the model wrote.
 * - NOTHING HERE DECIDES WHAT MAY RUN. Normalizing yields a tool name and an
 *   arguments object, which then go through the same allowlist check and the
 *   target tool's own schema validation as a perfectly-formed call.
 */
import { createHash } from 'node:crypto';
import { InvalidToolInputError, type Tool, type ToolCallRepairFunction, type ToolSet } from 'ai';
import { clipToolName } from './tool-error-schema';

/** The envelope written out, for every error that has to say what to send. */
export const EXECUTE_TOOL_CALL_SHAPE =
  'execute_tool({"tool_name": "<deferred tool name>", "parameters": {<that tool\'s own arguments>}})';

/**
 * Key a repaired call uses to carry the reason its arguments could not be
 * read. `repairDeferredToolCall` produces it and `normalizeExecuteToolInput`
 * turns it into the error, so a parse failure travels the same path, and is
 * persisted the same way, as every other execute_tool error.
 */
export const INVALID_ARGUMENTS_KEY = '__invalid_arguments';

/**
 * Key carrying a digest of the raw, unparseable arguments beside the reason.
 * Not read by the normalizer: it exists so the repaired call's identity — which
 * execute_tool's repeat warning keys on — is the call the model actually sent.
 * Two different malformed calls can fail at the same position with the same
 * guessed tool, and so share the same explanation word for word.
 */
export const RAW_ARGUMENTS_DIGEST_KEY = '__raw_arguments_sha256';

const TOOL_NAME_KEYS = ['tool_name', 'toolName', 'name', 'tool'] as const;
const PARAMETER_KEYS = ['parameters', 'arguments', 'args', 'input', 'params'] as const;

export type NormalizedEnvelope =
  | {
      readonly ok: true;
      readonly toolName: string;
      readonly parameters: Record<string, unknown>;
      /** What was unwrapped, in words for the model; empty for a well-formed call. */
      readonly notes: readonly string[];
    }
  | { readonly ok: false; readonly error: string };

/**
 * What the model is told when `tool_name` never arrived (#2461).
 *
 * `{}` is what the AI SDK hands over when a call carried NO argument tokens
 * (`parseToolCall` coerces an empty string to `{}`), so a response cut off the
 * instant the tool-use block opened looks exactly like a model that sent an
 * empty object. The wording therefore offers each cause its own recovery.
 */
export const MISSING_TOOL_NAME_ERROR =
  'execute_tool requires tool_name, and this call did not carry one. ' +
  'If you did set it, the response was cut off before the arguments finished — an oversized ' +
  'parameters payload is the usual reason, and retrying unchanged would fail the same way, so ' +
  're-send with fewer items per call. If you left it out, re-send the same call with tool_name set. ' +
  `Shape: ${EXECUTE_TOOL_CALL_SHAPE}`;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `JSON.parse`, or `undefined` — for the double-encoding cases only. */
function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isPlainObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

type Entry = { readonly key: string; readonly value: unknown };

/** The keys from `keys` that carry a value (null counts as absent), in `keys` order. */
function presentEntries(source: Record<string, unknown>, keys: readonly string[]): Entry[] {
  return keys
    .filter((key) => Object.hasOwn(source, key) && source[key] != null)
    .map((key) => ({ key, value: source[key] }));
}

/** A description of the disagreement when aliases carry different values, else undefined. */
function conflictBetween(entries: readonly Entry[], what: string): string | undefined {
  const distinct = new Set(entries.map((entry) => JSON.stringify(entry.value)));
  return distinct.size > 1 ? `${entries.map((entry) => `"${entry.key}"`).join(' and ')} give different ${what}` : undefined;
}

function ambiguous(reason: string): NormalizedEnvelope {
  return {
    ok: false,
    error: `execute_tool's arguments are ambiguous — ${reason} — so nothing ran. Send one tool name and one arguments object: ${EXECUTE_TOOL_CALL_SHAPE}`,
  };
}

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Read an `execute_tool` input into a tool name and an arguments object, or
 * say precisely why it cannot be.
 *
 * Pure. Accepts `unknown` because the provider-facing schema is the only thing
 * that constrains what arrives, and a model that ignores it is the case this
 * function exists for.
 */
export function normalizeExecuteToolInput(input: unknown): NormalizedEnvelope {
  const notes: string[] = [];

  let envelope: unknown = input;
  if (typeof envelope === 'string') {
    const parsed = parseJsonObject(envelope);
    if (parsed === undefined) {
      return { ok: false, error: `execute_tool's arguments must be a JSON object, not a string. Shape: ${EXECUTE_TOOL_CALL_SHAPE}` };
    }
    envelope = parsed;
    notes.push('The arguments arrived as a JSON-encoded string; send them as a plain JSON object.');
  }

  if (!isPlainObject(envelope)) {
    return {
      ok: false,
      error: `execute_tool's arguments must be a JSON object (received ${describeType(envelope)}). Shape: ${EXECUTE_TOOL_CALL_SHAPE}`,
    };
  }

  if (typeof envelope[INVALID_ARGUMENTS_KEY] === 'string') {
    return { ok: false, error: envelope[INVALID_ARGUMENTS_KEY] };
  }

  const keys = Object.keys(envelope);
  if (keys.length === 0) return { ok: false, error: MISSING_TOOL_NAME_ERROR };

  // Every alias that carries a value is looked at, not just the first: two
  // that disagree have no single reading, and picking one could run a tool or
  // arguments the model did not mean. Duplicates that agree are harmless.
  const topNames = presentEntries(envelope, TOOL_NAME_KEYS);
  const topParams = presentEntries(envelope, PARAMETER_KEYS);
  const topConflict = conflictBetween(topNames, 'tool names') ?? conflictBetween(topParams, 'argument objects');
  if (topConflict) return ambiguous(topConflict);

  let nameEntry: Entry | undefined = topNames[0];
  let paramsEntry: Entry | undefined = topParams[0];
  let container: Record<string, unknown> = envelope;
  let reserved = new Set<string>([...topNames, ...topParams].map((entry) => entry.key));

  // `{"parameters": {"tool_name": "x", ...}}` — the name went one level too
  // deep. Only `tool_name`/`toolName` count here: a bare `name` inside a tool's
  // arguments is far too likely to be an argument of that tool.
  if (nameEntry === undefined && paramsEntry !== undefined && isPlainObject(paramsEntry.value)) {
    const inner = paramsEntry.value;
    const innerNames = presentEntries(inner, ['tool_name', 'toolName']);
    if (innerNames.length > 0 && typeof innerNames[0].value === 'string') {
      // Keys beside the wrapper would be dropped by unwrapping it — refuse
      // rather than lose them silently.
      const outer = keys.filter((key) => key !== paramsEntry!.key);
      if (outer.length > 0) {
        return ambiguous(`"tool_name" is nested inside "${paramsEntry.key}" while other keys (${outer.slice(0, 10).join(', ')}) sit outside it`);
      }
      // Narrower than at the top level: inside a tool's arguments, `input` or
      // `args` may well be an argument of that tool, not a wrapper.
      const innerParams = presentEntries(inner, ['parameters', 'arguments']);
      const innerConflict = conflictBetween(innerNames, 'tool names') ?? conflictBetween(innerParams, 'argument objects');
      if (innerConflict) return ambiguous(innerConflict);
      nameEntry = innerNames[0];
      paramsEntry = innerParams[0];
      container = inner;
      reserved = new Set<string>([...innerNames, ...innerParams].map((entry) => entry.key));
      notes.push('"tool_name" belongs at the top level of execute_tool, beside "parameters" — not inside it.');
    }
  }

  if (nameEntry === undefined) {
    return {
      ok: false,
      error:
        `execute_tool requires tool_name, and this call did not carry one (keys received: ${keys.slice(0, 10).join(', ')}). ` +
        `Put the deferred tool's name in tool_name and its arguments in parameters: ${EXECUTE_TOOL_CALL_SHAPE}`,
    };
  }
  if (typeof nameEntry.value !== 'string' || nameEntry.value.trim() === '') {
    return {
      ok: false,
      error: `tool_name must be a non-empty string (received ${describeType(nameEntry.value)}). Shape: ${EXECUTE_TOOL_CALL_SHAPE}`,
    };
  }
  const toolName = nameEntry.value.trim();
  if (container === envelope && nameEntry.key !== 'tool_name') {
    notes.push(`Use "tool_name", not "${nameEntry.key}", for the tool to run.`);
  }

  let parameters: Record<string, unknown> = {};
  if (paramsEntry !== undefined && paramsEntry.value != null) {
    const value = paramsEntry.value;
    if (isPlainObject(value)) {
      parameters = value;
    } else if (typeof value === 'string' && parseJsonObject(value) !== undefined) {
      parameters = parseJsonObject(value)!;
      notes.push('"parameters" arrived as a JSON-encoded string; send it as a plain JSON object.');
    } else {
      return {
        ok: false,
        error:
          `parameters must be a JSON object of ${clipToolName(toolName)}'s own arguments (received ${describeType(value)}). ` +
          `Shape: ${EXECUTE_TOOL_CALL_SHAPE}`,
      };
    }
    if (paramsEntry.key !== 'parameters') {
      notes.push(`Use "parameters", not "${paramsEntry.key}", for the tool's arguments.`);
    }
  }

  // Arguments flattened beside the name: `{"tool_name": "bash", "command": "ls"}`.
  // Taken only when nothing was sent as parameters. With both present there is
  // no single reading — were the outside keys meant as arguments or not? — so
  // the call is refused rather than run with some of them dropped.
  const stray = Object.keys(container).filter((key) => !reserved.has(key));
  if (stray.length > 0) {
    if (Object.keys(parameters).length > 0) {
      return ambiguous(`keys outside "parameters" (${stray.slice(0, 10).join(', ')}) beside a non-empty "parameters"`);
    }
    parameters = Object.fromEntries(stray.map((key) => [key, container[key]]));
    notes.push('The tool\'s arguments go inside "parameters", not beside "tool_name".');
  }

  return { ok: true, toolName, parameters, notes };
}

/**
 * The `execute_tool` instances this server created, so the repair function —
 * which the SDK hands only the top-level tool set, by name — never touches a
 * caller-supplied tool that merely shares the name. A WeakSet rather than a
 * property on the tool: nothing about the tool the provider sees changes.
 */
const serverExecuteTools = new WeakSet<Tool>();

export function registerServerExecuteTool(executeTool: Tool): void {
  serverExecuteTools.add(executeTool);
}

export function isServerExecuteTool(executeTool: Tool): boolean {
  return serverExecuteTools.has(executeTool);
}

/** First native parse error message, e.g. "Expected ',' or '}' after property value in JSON at position 52". */
function jsonParseMessage(text: string): string {
  try {
    JSON.parse(text);
    return 'unknown parse error';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const GUESSED_TOOL_NAME = /"tool_name"\s*:\s*"([A-Za-z0-9_.:-]{1,192})"/;

function unparseableArgumentsMessage(raw: string): string {
  const guessed = GUESSED_TOOL_NAME.exec(raw)?.[1];
  return [
    `execute_tool's arguments were not valid JSON, so nothing ran${guessed ? ` (it looks like you meant tool_name "${guessed}")` : ''}.`,
    `The parser said: ${jsonParseMessage(raw).slice(0, 300)}.`,
    'The usual cause is a double quote or line break inside a string value that was not escaped — a quoted shell command, a heredoc, file contents or code.',
    'Escape each " inside a string as \\" and each line break as \\n. A very long payload can also be cut off mid-way: send large bodies in smaller pieces.',
    `Re-send one JSON object: {"tool_name": "${guessed ?? '<tool name>'}", "parameters": {...}}.`,
  ].join(' ');
}

/**
 * `experimental_repairToolCall` for every stream that exposes `execute_tool`.
 *
 * Arguments that are not valid JSON fail before `execute_tool` ever runs, so
 * it can neither fix nor explain them, and the SDK reports them as a tool
 * error that the stream redacts to "An error occurred." for the client and for
 * every later turn. Rewritten into a call carrying the reason, the model gets a
 * tool RESULT that names the mistake (unescaped quotes, truncation) — never a
 * guess at what the broken JSON meant. The call keeps its name, so the part
 * the stream already opened still describes the tool that ran.
 *
 * A deferred tool called DIRECTLY is deliberately not rerouted: renaming the
 * call would leave that already-opened part (`tool-bash`) holding an
 * execute_tool envelope, live and in storage. The SDK's own unavailable-tool
 * error lists execute_tool among the tools the model can call.
 *
 * Anything else returns `null`, leaving the SDK's own handling untouched.
 */
export const repairDeferredToolCall: ToolCallRepairFunction<ToolSet> = async ({ toolCall, tools, error }) => {
  const executeTool = Object.hasOwn(tools, 'execute_tool') ? tools.execute_tool : undefined;
  // Only the execute_tool this server created. An API caller can supply its own
  // tool under that name; rewriting its malformed call into a sentinel envelope
  // would hand the caller an executable-looking call the model never made.
  if (executeTool === undefined || !serverExecuteTools.has(executeTool)) return null;

  if (toolCall.toolName === 'execute_tool' && InvalidToolInputError.isInstance(error)) {
    return {
      ...toolCall,
      input: JSON.stringify({
        [INVALID_ARGUMENTS_KEY]: unparseableArgumentsMessage(toolCall.input),
        [RAW_ARGUMENTS_DIGEST_KEY]: createHash('sha256').update(toolCall.input).digest('hex'),
      }),
    };
  }

  return null;
};
