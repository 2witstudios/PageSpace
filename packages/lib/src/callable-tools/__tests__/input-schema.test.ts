import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { compileToolInputSchema, MAX_INPUT_PROPERTIES } from '../input-schema';

const compile = (schema: unknown) => compileToolInputSchema(schema);

describe('compileToolInputSchema', () => {
  it('compiles a flat object of primitives into a strict zod schema', () => {
    const result = compile({
      type: 'object',
      properties: {
        csvPath: { type: 'string', description: 'Path to the CSV' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        dryRun: { type: 'boolean' },
      },
      required: ['csvPath'],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.schema.safeParse({ csvPath: 'a.csv' }).success).toBe(true);
    expect(result.schema.safeParse({ csvPath: 'a.csv', limit: 5, dryRun: true }).success).toBe(true);
    expect(result.schema.safeParse({}).success).toBe(false);
    expect(result.schema.safeParse({ csvPath: 'a.csv', limit: 0 }).success).toBe(false);
    expect(result.schema.safeParse({ csvPath: 'a.csv', limit: 1.5 }).success).toBe(false);
    expect(result.schema.safeParse({ csvPath: 'a.csv', extra: 1 }).success).toBe(false);
  });

  it('keeps descriptions so tool_search shows them in the JSON Schema it returns', () => {
    const result = compile({
      type: 'object',
      properties: { url: { type: 'string', description: 'Page to scrape' } },
      required: ['url'],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const json = z.toJSONSchema(result.schema) as unknown as { properties: { url: { description?: string } } };
    expect(json.properties.url.description).toBe('Page to scrape');
  });

  it('supports string enums and arrays of primitives', () => {
    const result = compile({
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['csv', 'json'] },
        tags: { type: 'array', items: { type: 'string' }, maxItems: 3 },
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.schema.safeParse({ format: 'csv', tags: ['a'] }).success).toBe(true);
    expect(result.schema.safeParse({ format: 'xml' }).success).toBe(false);
    expect(result.schema.safeParse({ tags: ['a', 'b', 'c', 'd'] }).success).toBe(false);
    expect(result.schema.safeParse({ tags: [1] }).success).toBe(false);
  });

  it('accepts an object with no properties (a tool that takes no input)', () => {
    const result = compile({ type: 'object', properties: {} });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.schema.safeParse({}).success).toBe(true);
  });

  it('rejects a non-object top level', () => {
    const result = compile({ type: 'string' });
    expect(result).toEqual({ ok: false, error: expect.stringContaining('type "object"') });
  });

  it('rejects nested objects and arrays of arrays, naming the property', () => {
    const nested = compile({ type: 'object', properties: { opts: { type: 'object', properties: {} } } });
    expect(nested).toEqual({ ok: false, error: expect.stringContaining('opts') });
    const deep = compile({
      type: 'object',
      properties: { grid: { type: 'array', items: { type: 'array', items: { type: 'string' } } } },
    });
    expect(deep).toEqual({ ok: false, error: expect.stringContaining('grid') });
  });

  it('rejects unknown keywords instead of silently ignoring them', () => {
    const result = compile({
      type: 'object',
      properties: { url: { type: 'string', pattern: '^https://' } },
    });
    expect(result).toEqual({ ok: false, error: expect.stringContaining('pattern') });
  });

  it('rejects a required name that is not a property', () => {
    const result = compile({ type: 'object', properties: { a: { type: 'string' } }, required: ['b'] });
    expect(result).toEqual({ ok: false, error: expect.stringContaining('"b"') });
  });

  it('rejects bad property names and too many properties', () => {
    expect(compile({ type: 'object', properties: { 'bad name': { type: 'string' } } }).ok).toBe(false);
    const many = Object.fromEntries(
      Array.from({ length: MAX_INPUT_PROPERTIES + 1 }, (_, i) => [`p${i}`, { type: 'string' }]),
    );
    expect(compile({ type: 'object', properties: many }).ok).toBe(false);
  });

  it('rejects additionalProperties: true (inputs are always closed)', () => {
    const result = compile({ type: 'object', properties: {}, additionalProperties: true });
    expect(result.ok).toBe(false);
  });

  it('rejects an empty enum and a non-string enum', () => {
    expect(compile({ type: 'object', properties: { a: { type: 'string', enum: [] } } }).ok).toBe(false);
    expect(compile({ type: 'object', properties: { a: { type: 'string', enum: [1] } } }).ok).toBe(false);
  });

  it('rejects a prototype key as a type with the property-specific message, instead of throwing', () => {
    for (const type of ['constructor', 'toString', '__proto__']) {
      const result = compile({ type: 'object', properties: { a: { type } } });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('property "a"');
    }
  });

  it('rejects an enum value that breaks its own minLength/maxLength, so the validator matches the schema', () => {
    expect(compile({ type: 'object', properties: { fmt: { type: 'string', enum: ['csv', 'json'], maxLength: 3 } } }).ok).toBe(false);
    expect(compile({ type: 'object', properties: { fmt: { type: 'string', enum: ['csv', 'tsv'], maxLength: 3 } } }).ok).toBe(true);
    expect(compile({
      type: 'object', properties: { fmts: { type: 'array', items: { type: 'string', enum: ['a', 'bbb'], minLength: 2 } } },
    }).ok).toBe(false);
  });

  it('rejects property names that would touch the prototype instead of adding a field', () => {
    const proto = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"]}');
    expect(compile(proto).ok).toBe(false);
    expect(compile({ type: 'object', properties: { constructor: { type: 'string' } } }).ok).toBe(false);
  });

  it('refuses length and item bounds that are not nonnegative integers, but keeps fractional and negative minimum/maximum', () => {
    const prop = (p: Record<string, unknown>) => compile({ type: 'object', properties: { a: p } });
    expect(prop({ type: 'string', maxLength: -1 }).ok).toBe(false);
    expect(prop({ type: 'string', minLength: 1.5 }).ok).toBe(false);
    expect(prop({ type: 'string', enum: ['x'], maxLength: -1 }).ok).toBe(false);
    expect(prop({ type: 'array', items: { type: 'string' }, maxItems: 1.5 }).ok).toBe(false);
    expect(prop({ type: 'array', items: { type: 'string' }, minItems: -2 }).ok).toBe(false);
    expect(prop({ type: 'number', minimum: -1.5, maximum: 2.25 }).ok).toBe(true);
  });

  it('does not drop a required or unsupported key named with the empty string', () => {
    expect(compile({ type: 'object', properties: {}, required: [''] }).ok).toBe(false);
    expect(compile({ type: 'object', properties: { a: { type: 'string', '': 1 } } }).ok).toBe(false);
    expect(compile({ type: 'object', '': 1 }).ok).toBe(false);
  });

  it('counts string length in characters, as JSON Schema does, and still emits the bounds', () => {
    const result = compile({ type: 'object', properties: { a: { type: 'string', maxLength: 1, description: 'one char' }, b: { type: 'string', minLength: 2 } } });
    if (!result.ok) throw new Error(result.error);
    expect(result.schema.safeParse({ a: '😀' }).success).toBe(true);
    expect(result.schema.safeParse({ a: 'ab' }).success).toBe(false);
    expect(result.schema.safeParse({ b: '😀' }).success).toBe(false);
    const json = z.toJSONSchema(result.schema) as { properties: Record<string, Record<string, unknown>> };
    expect(json.properties.a).toMatchObject({ type: 'string', maxLength: 1, description: 'one char' });
    expect(json.properties.b).toMatchObject({ minLength: 2 });
    expect(compile({ type: 'object', properties: { a: { type: 'string', enum: ['😀'], maxLength: 1 } } }).ok).toBe(true);
  });
});
