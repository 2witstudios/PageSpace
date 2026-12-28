import { describe, it, expect } from 'vitest';
import { resolveDescriptionSeed } from '../description-seed';

describe('resolveDescriptionSeed', () => {
  it('skips when the document is already cached with its revision', () => {
    expect(resolveDescriptionSeed({ cached: { contentRevision: 0 }, page: { content: '<p>x</p>', contentRevision: 3 } })).toEqual({ kind: 'skip' });
  });

  it('seeds content together with the revision read alongside it', () => {
    expect(resolveDescriptionSeed({ cached: undefined, page: { content: '<p>x</p>', contentRevision: 3 } }))
      .toEqual({ kind: 'seed', content: '<p>x</p>', contentMode: 'html', contentRevision: 3 });
    expect(resolveDescriptionSeed({ cached: undefined, page: { content: '', contentRevision: 0, contentMode: 'markdown' } }))
      .toEqual({ kind: 'seed', content: '', contentMode: 'markdown', contentRevision: 0 });
  });

  it('fetches when the content comes without a revision', () => {
    expect(resolveDescriptionSeed({ cached: undefined, page: { content: '<p>x</p>' } })).toEqual({ kind: 'fetch' });
  });

  it('fetches when the cached document has no revision', () => {
    expect(resolveDescriptionSeed({ cached: {}, page: {} })).toEqual({ kind: 'fetch' });
  });

  it('fetches on absent or null content instead of seeding an empty document a save could write back', () => {
    expect(resolveDescriptionSeed({ cached: undefined, page: { contentRevision: 3 } })).toEqual({ kind: 'fetch' });
    expect(resolveDescriptionSeed({ cached: undefined, page: { content: null, contentRevision: 3 } })).toEqual({ kind: 'fetch' });
  });
});
