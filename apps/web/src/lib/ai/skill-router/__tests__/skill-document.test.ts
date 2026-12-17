import { describe, it, expect } from 'vitest';
import { skillDocumentText, skillDocumentKey } from '../skill-document';

describe('skillDocumentText', () => {
  it('is the name, the description and the example requests, one per line', () => {
    expect(
      skillDocumentText({ trigger: 'canvas-websites', description: 'Builds sites.', examples: ['make a landing page', 'fix my form'] }),
    ).toBe('canvas-websites: Builds sites.\nExample requests:\n- make a landing page\n- fix my form');
  });

  it('omits the examples heading when a skill has none', () => {
    expect(skillDocumentText({ trigger: 'x', description: 'D', examples: [] })).toBe('x: D');
  });

  it('flattens user-authored text to single lines', () => {
    expect(skillDocumentText({ trigger: 'x', description: 'a\n\nb', examples: ['c\nd'] })).toBe(
      'x: a b\nExample requests:\n- c d',
    );
  });
});

describe('skillDocumentKey', () => {
  it('changes when the document changes, so an edited skill is re-embedded', () => {
    const base = { trigger: 'x', description: 'D', examples: ['e'] };
    expect(skillDocumentKey('m', base)).toBe(skillDocumentKey('m', { ...base }));
    expect(skillDocumentKey('m', base)).not.toBe(skillDocumentKey('m', { ...base, description: 'E' }));
    expect(skillDocumentKey('m', base)).not.toBe(skillDocumentKey('other-model', base));
  });
});
