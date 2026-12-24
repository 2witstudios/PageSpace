/**
 * The input schema of an agent-built callable tool.
 *
 * An agent registers a tool with a JSON Schema for its arguments. The model
 * then calls the tool like any other, the AI SDK validates the arguments, and
 * the script receives them as JSON on stdin. Only a small, closed subset of
 * JSON Schema is accepted: a flat object of strings, numbers, integers,
 * booleans, string enums and arrays of those. That subset is what models fill
 * reliably, what every provider's function-calling accepts, and what a script
 * can parse without surprises. Anything outside it is REJECTED with the
 * offending property named, never silently dropped: a keyword the validator
 * ignored would be a constraint the author believes holds and does not.
 *
 * Pure: no I/O.
 */
import { z } from 'zod';

export const MAX_INPUT_PROPERTIES = 24;
const PROPERTY_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Names that would set or shadow the shape object's prototype instead of adding a field. */
const RESERVED_PROPERTY_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ENUM_VALUES = 64;
const MAX_DESCRIPTION_LENGTH = 512;

export type CompiledInputSchema =
  | { ok: true; schema: z.ZodObject<Record<string, z.ZodType>> }
  | { ok: false; error: string };

type Fail = { ok: false; error: string };
type Leaf = { ok: true; schema: z.ZodType } | Fail;

const COMMON_KEYS = new Set(['type', 'description']);
const ALLOWED_KEYS: Record<string, ReadonlySet<string>> = {
  string: new Set([...COMMON_KEYS, 'enum', 'minLength', 'maxLength']),
  number: new Set([...COMMON_KEYS, 'minimum', 'maximum']),
  integer: new Set([...COMMON_KEYS, 'minimum', 'maximum']),
  boolean: COMMON_KEYS,
  array: new Set([...COMMON_KEYS, 'items', 'minItems', 'maxItems']),
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const fail = (error: string): Fail => ({ ok: false, error });

function optionalNumber(prop: Record<string, unknown>, key: string, where: string): number | undefined | Fail {
  const value = prop[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) return fail(`${where}: "${key}" must be a number`);
  return value;
}

/** A length or item-count bound: JSON Schema requires a nonnegative integer. */
function optionalCount(prop: Record<string, unknown>, key: string, where: string): number | undefined | Fail {
  const value = prop[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return fail(`${where}: "${key}" must be a nonnegative integer`);
  }
  return value;
}

/** Length in characters (code points), as JSON Schema counts it, not UTF-16 units. */
const charLength = (value: string): number => [...value].length;

function isFail(value: unknown): value is Fail {
  return isRecord(value) && value.ok === false;
}

function withDescription(schema: z.ZodType, prop: Record<string, unknown>, where: string): Leaf {
  const description = prop.description;
  if (description === undefined) return { ok: true, schema };
  if (typeof description !== 'string' || description.length > MAX_DESCRIPTION_LENGTH) {
    return fail(`${where}: "description" must be a string of at most ${MAX_DESCRIPTION_LENGTH} characters`);
  }
  return { ok: true, schema: schema.describe(description) };
}

function compileLeaf(prop: unknown, where: string, allowArray: boolean): Leaf {
  if (!isRecord(prop)) return fail(`${where} must be an object with a "type"`);
  const type = prop.type;
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(ALLOWED_KEYS, type) || (type === 'array' && !allowArray)) {
    return fail(
      allowArray
        ? `${where}: "type" must be one of string, number, integer, boolean, array (nested objects are not supported — flatten them into top-level properties)`
        : `${where}: array items must be string, number, integer or boolean`,
    );
  }
  const unknownKey = Object.keys(prop).find((key) => !ALLOWED_KEYS[type].has(key));
  if (unknownKey !== undefined) return fail(`${where}: "${unknownKey}" is not supported for type ${type}`);

  switch (type) {
    case 'string': {
      if (prop.enum !== undefined) {
        const values = prop.enum;
        if (!Array.isArray(values) || values.length === 0 || values.length > MAX_ENUM_VALUES ||
          !values.every((v): v is string => typeof v === 'string')) {
          return fail(`${where}: "enum" must be 1-${MAX_ENUM_VALUES} strings`);
        }
        const enumMin = optionalCount(prop, 'minLength', where);
        if (isFail(enumMin)) return enumMin;
        const enumMax = optionalCount(prop, 'maxLength', where);
        if (isFail(enumMax)) return enumMax;
        const misfit = values.find((v) => (enumMin !== undefined && charLength(v) < enumMin) || (enumMax !== undefined && charLength(v) > enumMax));
        if (misfit !== undefined) return fail(`${where}: enum value "${misfit}" breaks its own minLength/maxLength`);
        return withDescription(z.enum(values as [string, ...string[]]), prop, where);
      }
      const min = optionalCount(prop, 'minLength', where);
      if (isFail(min)) return min;
      const max = optionalCount(prop, 'maxLength', where);
      if (isFail(max)) return max;
      if (min === undefined && max === undefined) return withDescription(z.string(), prop, where);
      // Checked in characters (zod's .min/.max count UTF-16 units); the bounds still reach the model's JSON Schema.
      const schema = z
        .string()
        .refine((v) => min === undefined || charLength(v) >= min, { message: `Must be at least ${min} characters` })
        .refine((v) => max === undefined || charLength(v) <= max, { message: `Must be at most ${max} characters` })
        .meta({ ...(min !== undefined && { minLength: min }), ...(max !== undefined && { maxLength: max }) });
      return withDescription(schema, prop, where);
    }
    case 'number':
    case 'integer': {
      let schema = type === 'integer' ? z.number().int() : z.number();
      const min = optionalNumber(prop, 'minimum', where);
      if (isFail(min)) return min;
      const max = optionalNumber(prop, 'maximum', where);
      if (isFail(max)) return max;
      if (min !== undefined) schema = schema.min(min);
      if (max !== undefined) schema = schema.max(max);
      return withDescription(schema, prop, where);
    }
    case 'boolean':
      return withDescription(z.boolean(), prop, where);
    default: {
      const items = compileLeaf(prop.items, `${where}.items`, false);
      if (!items.ok) return fail(`${where}: ${items.error}`);
      let schema = z.array(items.schema);
      const min = optionalCount(prop, 'minItems', where);
      if (isFail(min)) return min;
      const max = optionalCount(prop, 'maxItems', where);
      if (isFail(max)) return max;
      if (min !== undefined) schema = schema.min(min);
      if (max !== undefined) schema = schema.max(max);
      return withDescription(schema, prop, where);
    }
  }
}

export function compileToolInputSchema(input: unknown): CompiledInputSchema {
  if (!isRecord(input) || input.type !== 'object') {
    return fail('inputSchema must be a JSON Schema with type "object" at the top level');
  }
  const unknownTop = Object.keys(input).find(
    (key) => !['type', 'properties', 'required', 'additionalProperties', 'description'].includes(key),
  );
  if (unknownTop !== undefined) return fail(`inputSchema: "${unknownTop}" is not supported at the top level`);
  if (input.additionalProperties !== undefined && input.additionalProperties !== false) {
    return fail('inputSchema: additionalProperties must be false or omitted (tool inputs are always closed)');
  }
  const properties = input.properties ?? {};
  if (!isRecord(properties)) return fail('inputSchema: "properties" must be an object');
  const names = Object.keys(properties);
  if (names.length > MAX_INPUT_PROPERTIES) {
    return fail(`inputSchema: at most ${MAX_INPUT_PROPERTIES} properties`);
  }
  const required = input.required ?? [];
  if (!Array.isArray(required) || !required.every((r): r is string => typeof r === 'string')) {
    return fail('inputSchema: "required" must be an array of property names');
  }
  const missing = required.find((name) => !names.includes(name));
  if (missing !== undefined) return fail(`inputSchema: required property "${missing}" is not defined in properties`);

  const shape: Record<string, z.ZodType> = {};
  for (const name of names) {
    if (!PROPERTY_NAME_PATTERN.test(name)) {
      return fail(`inputSchema: property name "${name}" must be letters, digits and underscores (max 64)`);
    }
    if (RESERVED_PROPERTY_NAMES.has(name)) {
      return fail(`inputSchema: property name "${name}" is reserved; pick another name`);
    }
    const leaf = compileLeaf(properties[name], `property "${name}"`, true);
    if (!leaf.ok) return leaf;
    shape[name] = required.includes(name) ? leaf.schema : leaf.schema.optional();
  }
  return { ok: true, schema: z.object(shape).strict() };
}
