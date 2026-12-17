import { describe, it, expect } from 'vitest';
import { cosine, shortlist, SHORTLIST_SIZE } from '../shortlist';

describe('cosine', () => {
  it('is 1 for parallel vectors, 0 for orthogonal, and 0 for a zero vector', () => {
    expect(cosine([1, 2], [2, 4])).toBeCloseTo(1);
    expect(cosine([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosine([0, 0], [1, 1])).toBe(0);
  });

  it('returns 0 when the dimensions differ (vectors from two different models)', () => {
    expect(cosine([1, 0, 0], [1, 0])).toBe(0);
  });
});

describe('shortlist', () => {
  const docs = [
    { trigger: 'a', vector: [1, 0] },
    { trigger: 'b', vector: [0.9, 0.1] },
    { trigger: 'c', vector: [0, 1] },
  ];

  it('ranks candidates by cosine to the query, best first', () => {
    expect(shortlist([1, 0], docs).map((c) => c.trigger)).toEqual(['a', 'b', 'c']);
  });

  it('keeps only skills this agent is permitted to use', () => {
    expect(shortlist([1, 0], docs, { permitted: new Set(['b', 'c']) }).map((c) => c.trigger)).toEqual(['b', 'c']);
  });

  it('caps the list at k', () => {
    expect(shortlist([1, 0], docs, { k: 1 })).toHaveLength(1);
  });

  it('defaults to a shortlist of 8-12', () => {
    expect(SHORTLIST_SIZE).toBeGreaterThanOrEqual(8);
    expect(SHORTLIST_SIZE).toBeLessThanOrEqual(12);
  });

  it('breaks ties by trigger so the result is deterministic', () => {
    const tied = [
      { trigger: 'z', vector: [1, 0] },
      { trigger: 'y', vector: [1, 0] },
    ];
    expect(shortlist([1, 0], tied).map((c) => c.trigger)).toEqual(['y', 'z']);
  });
});
