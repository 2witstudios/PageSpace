import { describe, it, expect } from 'vitest';
import { toStorableError, toStorableText } from '../storable-text';

describe('toStorableText', () => {
  it.each([
    ['plain text', 'plain text'],
    ['a\0b\0', 'ab'],
    ['cut \ud83d', 'cut \uFFFD'],
    ['whole \u{1F600}', 'whole \u{1F600}'],
  ])('given %j, returns %j', (input, expected) => {
    expect(toStorableText(input)).toBe(expected);
  });
});

describe('toStorableError', () => {
  it('keeps the name and code, and cleans the message and stack', () => {
    const error = Object.assign(new TypeError('bad \0 byte'), { code: 'EBAD' });

    const storable = toStorableError(error);

    expect(storable).toMatchObject({ name: 'TypeError', message: 'bad  byte', code: 'EBAD' });
    expect(storable.stack).not.toContain('\0');
  });

  it('wraps a thrown value that is not an error', () => {
    expect(toStorableError('boom').message).toBe('boom');
  });
});
