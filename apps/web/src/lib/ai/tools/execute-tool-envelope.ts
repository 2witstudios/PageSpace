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
import { InvalidToolInputError, NoSuchToolError, type Tool, type ToolCallRepairFunction, type ToolSet } from 'ai';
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

function firstPresent(
  source: Record<string, unknown>,
  keys: readonly string[],
): { key: string; value: unknown } | undefined {
  for (const key of keys) {
    if (Object.hasOwn(source, key)) return { key, value: source[key] };
  }
  return undefined;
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

  let nameEntry = firstPresent(envelope, TOOL_NAME_KEYS);
  let paramsEntry = firstPresent(envelope, PARAMETER_KEYS);
  let container: Record<string, unknown> = envelope;

  // `{"parameters": {"tool_name": "x", ...}}` — the name went one level too
  // deep. Only `tool_name`/`toolName` count here: a bare `name` inside a tool's
  // arguments is far too likely to be an argument of that tool.
  if (nameEntry === undefined && paramsEntry !== undefined && isPlainObject(paramsEntry.value)) {
    const inner = paramsEntry.value;
    const innerName = firstPresent(inner, ['tool_name', 'toolName']);
    if (innerName !== undefined && typeof innerName.value === 'string') {
      nameEntry = innerName;
      container = inner;
      // Narrower than at the top level: inside a tool's arguments, `input` or
      // `args` may well be an argument of that tool, not a wrapper.
      paramsEntry = firstPresent(inner, ['parameters', 'arguments']);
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
  // Taken only when nothing was sent as parameters — with both present there is
  // no single reading, and the stray keys are named instead of merged.
  const reserved = new Set<string>([nameEntry.key, ...(paramsEntry ? [paramsEntry.key] : [])]);
  const stray = Object.keys(container).filter((key) => !reserved.has(key));
  if (stray.length > 0) {
    if (Object.keys(parameters).length === 0) {
      parameters = Object.fromEntries(stray.map((key) => [key, container[key]]));
      notes.push('The tool\'s arguments go inside "parameters", not beside "tool_name".');
    } else {
      notes.push(`Ignored keys outside "parameters": ${stray.slice(0, 10).join(', ')}. The tool's arguments go inside "parameters".`);
    }
  }

  return { ok: true, toolName, parameters, notes };
}

/**
 * The names each `execute_tool` instance can dispatch, so the repair function
 * — which the SDK hands only the top-level tool set — can tell a deferred tool
 * called directly from a name that exists nowhere. A WeakMap rather than a
 * property on the tool: nothing about the tool the provider sees changes.
 */
const deferredNamesByTool = new WeakMap<Tool, ReadonlySet<string>>();

export function registerDeferredTools(executeTool: Tool, names: Iterable<string>): void {
  deferredNamesByTool.set(executeTool, new Set(names));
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

function unparseableArgumentsMessage(raw: string, knownToolName?: string): string {
  const guessed = knownToolName ?? GUESSED_TOOL_NAME.exec(raw)?.[1];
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
 * Two failures happen before `execute_tool` ever runs, so it can neither fix
 * nor explain them, and the SDK reports both as a tool error that the stream
 * redacts to "An error occurred." for the client and for every later turn:
 *
 * - its arguments are not valid JSON. Rewritten into a call carrying the
 *   reason, so the model gets a tool RESULT that names the mistake (unescaped
 *   quotes, truncation) — never a guess at what the broken JSON meant.
 * - a deferred tool is called directly (`bash({...})` instead of
 *   `execute_tool({tool_name: "bash", ...})`). Rerouted through execute_tool,
 *   where the allowlist and the tool's own validation still apply.
 *
 * Anything else returns `null`, leaving the SDK's own handling untouched.
 */
export const repairDeferredToolCall: ToolCallRepairFunction<ToolSet> = async ({ toolCall, tools, error }) => {
  const executeTool = Object.hasOwn(tools, 'execute_tool') ? tools.execute_tool : undefined;
  if (executeTool === undefined) return null;

  if (toolCall.toolName === 'execute_tool' && InvalidToolInputError.isInstance(error)) {
    return {
      ...toolCall,
      input: JSON.stringify({ [INVALID_ARGUMENTS_KEY]: unparseableArgumentsMessage(toolCall.input) }),
    };
  }

  if (NoSuchToolError.isInstance(error) && deferredNamesByTool.get(executeTool)?.has(toolCall.toolName)) {
    const raw = toolCall.input.trim();
    const parameters = raw === '' ? {} : parseJsonObject(raw);
    const input =
      parameters === undefined
        ? { [INVALID_ARGUMENTS_KEY]: unparseableArgumentsMessage(raw, toolCall.toolName) }
        : { tool_name: toolCall.toolName, parameters };
    return { ...toolCall, toolName: 'execute_tool', input: JSON.stringify(input) };
  }

  return null;
};
