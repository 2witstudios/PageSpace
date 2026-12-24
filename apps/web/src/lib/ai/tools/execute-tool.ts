import { z } from 'zod';
import { jsonSchema, type Tool, type ToolSet } from 'ai';
import type { ToolExecutionContext } from '../core/types';
import {
  describeToolSchema,
  formatExecuteToolCallExample,
  formatInvalidParametersError,
  formatUnknownToolError,
} from './tool-error-schema';
import { createHash } from 'node:crypto';
import { toModelOutputForSandboxFile } from '../core/sandbox-file-output';
import { normalizeExecuteToolInput, registerServerExecuteTool } from './execute-tool-envelope';

export { MISSING_TOOL_NAME_ERROR } from './execute-tool-envelope';

/**
 * Exported because the admin prompt viewer renders "the complete AI request
 * payload exactly as it would be sent to the LLM" and had a hand-typed copy of
 * this sentence in two places. They drifted the moment this one changed, so an
 * admin inspecting the context window saw an instruction the model is no longer
 * given — the exact opposite of what that screen is for.
 */
export const EXECUTE_TOOL_DESCRIPTION =
  'Execute any PageSpace tool by name. Use tool_search to discover what exists, and to check a schema when a filter or limit has to be right — unrecognised optional keys are dropped, not rejected. A call rejected for bad parameters comes back with the schema, so that mistake needs no lookup.';

/**
 * The envelope as the provider is told about it — written by hand, not
 * derived from zod.
 *
 * Derivation was the bug. The AI SDK's zod conversion stamps
 * `additionalProperties: false` onto EVERY object in a tool schema, and the
 * `z.record` that used to stand behind `parameters` is an object with no named
 * properties — so every provider was told that `parameters` must be `{}`. A
 * model or provider that honours the schema (constrained decoding, strict
 * mode) does exactly that, and the call arrives with nothing in it. The
 * descriptions carry the rest: where the arguments go, and where the
 * parameter names come from.
 *
 * Exported because the admin prompt viewers render the request "exactly as it
 * would be sent to the LLM" and must show this, not a hand-typed copy.
 */
/**
 * Spelled out rather than `as const`: it must be assignable both to the SDK's
 * `JSONSchema7` and to the admin viewers' own `JsonSchema`, and a readonly
 * tuple for `required` is neither.
 */
type ExecuteToolInputJsonSchema = {
  type: 'object';
  properties: {
    tool_name: { type: 'string'; description: string };
    parameters: { type: 'object'; description: string; additionalProperties: true };
  };
  required: string[];
  additionalProperties: false;
};

export const EXECUTE_TOOL_INPUT_JSON_SCHEMA: ExecuteToolInputJsonSchema = {
  type: 'object',
  properties: {
    tool_name: {
      type: 'string',
      description:
        'Exact name of the deferred tool to run, e.g. "bash". Not tool_search, and not a tool you can already call directly.',
    },
    parameters: {
      type: 'object',
      description:
        'That tool\'s own arguments as a JSON object, keyed exactly as its schema names them (tool_search("select:<tool_name>") returns the schema). {} only for a tool with no required arguments.',
      additionalProperties: true,
    },
  },
  required: ['tool_name', 'parameters'],
  additionalProperties: false,
};

/** Distinct failing calls remembered per execute_tool instance for the repeat warning. */
const MAX_REMEMBERED_FAILURES = 200;
/**
 * A failing call's identity for the repeat warning: a digest of the WHOLE call,
 * so memory stays bounded however large the call was, while two calls that
 * differ anywhere — even past a long shared prefix — never share a count.
 */
const signatureKey = (signature: string): string => createHash('sha256').update(signature).digest('hex');

export interface ExecuteToolOptions {
  /**
   * The tools the model can call DIRECTLY in this turn (core tools, the
   * always-upfront toggles, tool_search). Used only to answer a call that
   * sends one of them through execute_tool: tool_search is run, since it only
   * reads the catalog this turn already exposes; any other is pointed at its
   * direct call rather than reported as unknown. Never dispatched otherwise.
   */
  readonly directTools?: ToolSet;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;

/** The note goes beside a plain-object result; any other result shape is returned untouched. */
function withNote(result: unknown, notes: readonly string[]): unknown {
  if (notes.length === 0 || !isPlainObject(result) || 'note' in result) return result;
  return { ...result, note: notes.join(' ') };
}

export function createExecuteTool(allowedTools: ToolSet, options: ExecuteToolOptions = {}): Tool {
  const directTools = options.directTools ?? {};
  const failures = new Map<string, number>();

  /**
   * An error the HARNESS produced, with a warning when this exact call has
   * already failed. The audit found a retry of a failed call failing again
   * ~40% of the time, and runs of four identical consecutive calls; the error
   * the model got the first time evidently was not enough to make it change
   * anything, so the repeat says so in as many words.
   */
  const fail = (signature: string, message: string) => {
    const key = signatureKey(signature);
    const count = (failures.get(key) ?? 0) + 1;
    if (!failures.has(key) && failures.size >= MAX_REMEMBERED_FAILURES) {
      const oldest = failures.keys().next().value;
      if (oldest !== undefined) failures.delete(oldest);
    }
    failures.set(key, count);
    return {
      error:
        count > 1
          ? `This exact call already failed ${count - 1} time(s) with this error; sending it unchanged will fail again — change what the error names, or take a different approach. ${message}`
          : message,
    };
  };

  const tool: Tool = {
    description: EXECUTE_TOOL_DESCRIPTION,
    // Every envelope is accepted at this layer and read by
    // `normalizeExecuteToolInput` instead: a schema rejection here would reach
    // the model only as an SDK tool error — which the stream redacts to "An
    // error occurred." for the client and for every later turn — while an
    // error RESULT from `execute` survives intact. This loosens nothing about
    // what runs: the allowlist and the target tool's own schema both still
    // gate below.
    inputSchema: jsonSchema<unknown>(EXECUTE_TOOL_INPUT_JSON_SCHEMA, {
      validate: (value) => ({ success: true, value }),
    }),
    execute: async (input: unknown, executeOptions: unknown) => {
      const signatureOf = (value: unknown) => {
        try {
          return JSON.stringify(value) ?? String(value);
        } catch {
          return String(value);
        }
      };

      const envelope = normalizeExecuteToolInput(input);
      if (!envelope.ok) return fail(signatureOf(input), envelope.error);
      const { toolName: tool_name, parameters, notes } = envelope;
      const signature = signatureOf([tool_name, parameters]);

      const enabledTools = (executeOptions as { experimental_context?: ToolExecutionContext })
        ?.experimental_context?.enabledTools;

      // `Object.hasOwn`, not a truthiness check on the lookup: the registry is
      // a plain object, so `allowedTools['constructor']` (or 'toString', or
      // '__proto__') resolves up the prototype chain and comes back TRUTHY.
      const t = Object.hasOwn(allowedTools, tool_name) ? allowedTools[tool_name] : undefined;
      if (!t) {
        // Directly-callable tools, sent through execute_tool. Not "unknown":
        // the model has them, it just reached for the wrong door — and calling
        // one unknown sent agents looking for a near-miss name in the wrong
        // tier (`create_page` → "Did you mean: create_task?").
        const direct = Object.hasOwn(directTools, tool_name) ? directTools[tool_name] : undefined;
        if (direct && tool_name === 'tool_search' && direct.execute) {
          const parsed = (direct.inputSchema as z.ZodType).safeParse(parameters);
          if (!parsed.success) {
            return fail(signature, formatInvalidParametersError(tool_name, direct.inputSchema, parsed.error.message));
          }
          const result = await (direct.execute as (args: unknown, opts: unknown) => unknown)(parsed.data, executeOptions);
          return withNote(result, [
            ...notes,
            'tool_search is called directly — tool_search({"query": "select:name"}) — not through execute_tool.',
          ]);
        }
        if (direct) {
          return fail(
            signature,
            `"${tool_name}" is not a deferred tool: call ${tool_name} directly with these parameters, not through execute_tool. ` +
              `Its input schema: ${describeToolSchema(tool_name, direct.inputSchema)}`,
          );
        }

        // A name that is in no registry at all is a MISTAKE, not a permission
        // outcome. Suggestions come from what THIS caller may actually run.
        const reachable = Object.keys(allowedTools).filter(
          (name) => enabledTools == null || enabledTools.includes(name)
        );
        return fail(signature, formatUnknownToolError(tool_name, reachable));
      }
      if (enabledTools != null && !enabledTools.includes(tool_name)) {
        return { error: `Tool "${tool_name}" is not permitted for this agent.` };
      }
      if (!t.execute) {
        return { error: `Tool "${tool_name}" has no execute implementation.` };
      }
      const realSchema = t.inputSchema as z.ZodType;
      const parsed = realSchema.safeParse(parameters);
      if (!parsed.success) {
        // The schema goes in the error rather than a pointer to `tool_search`
        // (see `tool-error-schema.ts`), followed by the literal call with every
        // required key in place — the audit found agents holding the schema
        // that still put the arguments in the wrong part of the envelope.
        const example = formatExecuteToolCallExample(tool_name, realSchema);
        const message = formatInvalidParametersError(tool_name, realSchema, parsed.error.message);
        return fail(signature, example ? `${message}\nRe-send as: ${example}` : message);
      }
      const result = await (t.execute as (args: unknown, opts: unknown) => unknown)(parsed.data, executeOptions);
      return withNote(result, notes);
    },
    // readFile's image has to reach the model as an image here too, not as base64 JSON.
    toModelOutput: ({ output }) => toModelOutputForSandboxFile(output),
  };
  registerServerExecuteTool(tool);
  return tool;
}
