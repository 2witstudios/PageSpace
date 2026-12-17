/**
 * A tool's input schema, read the same way whether it is zod or a plain AI SDK
 * `jsonSchema()`.
 *
 * Every PageSpace tool is zod except one: `execute_tool`, whose provider-facing
 * schema has to be written by hand (see `EXECUTE_TOOL_INPUT_JSON_SCHEMA`). The
 * places that render or validate a tool outside the AI SDK — the voice
 * surface — go through these two helpers rather than casting to zod, so that
 * one exception cannot crash them.
 */
import { asSchema, type Tool } from 'ai';
import { z } from 'zod';

export const isZodToolSchema = (schema: unknown): schema is z.ZodType =>
  typeof schema === 'object' && schema !== null && '_zod' in schema;

/**
 * JSON Schema for a tool's input. Zod keeps zod's own default rendering — the
 * one the realtime surface has always sent — and a non-zod schema is returned
 * as written. Throws on an asynchronous schema: none exists in the registry,
 * and a session build should fail loudly rather than advertise a placeholder.
 */
export function toolInputJsonSchema(schema: Tool['inputSchema']): Record<string, unknown> {
  // Spread, not returned as-is: zod attaches non-enumerable extras (`~standard`)
  // to the rendered object, and only the plain JSON may go on the wire.
  if (isZodToolSchema(schema)) return { ...(z.toJSONSchema(schema) as Record<string, unknown>) };
  const json: unknown = asSchema(schema).jsonSchema;
  if (typeof json !== 'object' || json === null || typeof (json as { then?: unknown }).then === 'function') {
    throw new Error('Tool input schema is not a synchronous JSON Schema');
  }
  return { ...(json as Record<string, unknown>) };
}

export type ToolInputValidation =
  | { readonly success: true; readonly data: unknown }
  | { readonly success: false; readonly message: string };

/** `safeParse` for zod; the schema's own `validate` otherwise (none means anything is accepted). */
export async function validateToolInput(
  schema: Tool['inputSchema'],
  value: unknown,
): Promise<ToolInputValidation> {
  if (isZodToolSchema(schema)) {
    const parsed = schema.safeParse(value);
    return parsed.success ? { success: true, data: parsed.data } : { success: false, message: parsed.error.message };
  }
  const validate = asSchema(schema).validate;
  if (validate === undefined) return { success: true, data: value };
  const result = await validate(value);
  return result.success ? { success: true, data: result.value } : { success: false, message: result.error.message };
}
