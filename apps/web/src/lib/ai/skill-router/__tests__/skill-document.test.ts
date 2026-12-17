import { describe, it, expect } from 'vitest';
import { skillDocumentText, skillDocumentKey } from '../skill-document';

describe('skillDocumentText', () => {
  it('is the name and the description', () => {
    expect(skillDocumentText({ trigger: 'canvas-websites', description: 'Builds sites.' })).toBe('canvas-websites: Builds sites.');
  });

  it('flattens a user-authored description to one line', () => {
    expect(skillDocumentText({ trigger: 'x', description: 'a\n\nb' })).toBe('x: a b');
  });
});

describe('skillDocumentKey', () => {
  it('changes when the document changes, so an edited skill is re-embedded', () => {
    const base = { trigger: 'x', description: 'D' };
    expect(skillDocumentKey('m', base)).toBe(skillDocumentKey('m', { ...base }));
    expect(skillDocumentKey('m', base)).not.toBe(skillDocumentKey('m', { ...base, description: 'E' }));
    expect(skillDocumentKey('m', base)).not.toBe(skillDocumentKey('other-model', base));
  });
});
