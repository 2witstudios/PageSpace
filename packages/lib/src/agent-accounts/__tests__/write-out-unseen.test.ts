import { describe, expect, it } from 'vitest';
import { writeOutUnseen } from '../render-approval-body';

describe('writeOutUnseen', () => {
  it('writes out characters that hide or reorder text, and leaves ordinary text alone', () => {
    expect(writeOutUnseen('prod\u202egnigats')).toBe('prod\\u202egnigats');
    expect(writeOutUnseen('dev\u200b')).toBe('dev\\u200b');
    expect(writeOutUnseen('Équipe staging-1 🚀')).toBe('Équipe staging-1 🚀');
  });
});
