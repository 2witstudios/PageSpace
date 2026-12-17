import { describe, it, expect } from 'vitest';
import { splitOf, splitOfTurn, dropLeakedTurns, toHarnessPredictions, renderBakeoffReport, latencySummary } from '../bakeoff';
import type { ScoredTurn } from '../metrics';

describe('splitOf', () => {
  it('is deterministic per conversation, so all turns of a conversation share a split', () => {
    expect(splitOf('conv-a')).toBe(splitOf('conv-a'));
  });

  it('puts roughly 40% of conversations in dev', () => {
    const dev = Array.from({ length: 2000 }, (_, i) => splitOf(`c${i}`)).filter((s) => s === 'dev').length;
    expect(dev / 2000).toBeGreaterThan(0.35);
    expect(dev / 2000).toBeLessThan(0.45);
  });
});

describe('splitOfTurn', () => {
  it("uses a turn's published split when it has one, so results line up with eval-harness's split", () => {
    const hashed = splitOf('conv-a');
    const other = hashed === 'dev' ? 'test' : 'dev';
    expect(splitOfTurn({ conversationId: 'conv-a', split: other })).toBe(other);
  });

  it('falls back to the conversation hash', () => {
    expect(splitOfTurn({ conversationId: 'conv-a' })).toBe(splitOf('conv-a'));
  });
});

describe('dropLeakedTurns', () => {
  it('removes turns whose text is one of the indexed example requests', () => {
    const turns = [
      { id: '1', text: 'Write a plan page  for the garden project' },
      { id: '2', text: 'something else' },
    ];
    expect(dropLeakedTurns(turns, ['write a plan page for the garden project']).map((t) => t.id)).toEqual(['2']);
  });

  it('removes turns that contain an example, or that an example quotes (a verbatim opening sentence)', () => {
    const turns = [
      { id: 'starts', text: 'Build me a landing page for the bakery. Use the brand colours from the drive.' },
      { id: 'quoted', text: 'did you actually save the budget sheet' },
      { id: 'clean', text: 'what does this error mean' },
    ];
    const examples = ['build me a landing page for the bakery.', 'did you actually save the budget sheet? it is not there'];
    expect(dropLeakedTurns(turns, examples).map((t) => t.id)).toEqual(['clean']);
  });

  it('does not let a short generic example knock out every turn that contains it', () => {
    expect(dropLeakedTurns([{ id: '1', text: 'yes go ahead and do it' }], ['go ahead'])).toHaveLength(1);
  });
});

describe('toHarnessPredictions', () => {
  it('emits the eval-harness shape, zeroing candidates below the cosine floor', () => {
    const turns: ScoredTurn[] = [
      {
        id: 't1',
        conversationId: 'c',
        gold: [],
        candidates: [
          { trigger: 'a', cosine: 0.6, p: 0.9 },
          { trigger: 'b', cosine: 0.2, p: 0.8 },
        ],
      },
    ];
    expect(toHarnessPredictions(turns, 0.5)).toEqual([
      { id: 't1', candidates: [{ skill: 'a', p: 0.9 }, { skill: 'b', p: 0 }] },
    ]);
  });
});

describe('latencySummary', () => {
  it('reports p50 and p95', () => {
    const s = latencySummary(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(s).toEqual({ p50: 50, p95: 95, n: 100 });
  });
});

describe('renderBakeoffReport', () => {
  it('renders one row per decider with the fitted thresholds and held-out metrics', () => {
    const turn = (id: string, conversationId: string, gold: string[], p: number): ScoredTurn => ({
      id,
      conversationId,
      gold,
      candidates: [{ trigger: 'a', cosine: 0.9, p }],
    });
    const scored = Array.from({ length: 40 }, (_, i) => turn(String(i), `c${i}`, i % 3 === 0 ? ['a'] : [], i % 3 === 0 ? 0.95 : 0.1));
    const report = renderBakeoffReport([{ name: 'fake', scored, latenciesMs: [100, 200], kinds: new Map([['a', 'builtin']]) }]);
    expect(report).toContain('| fake |');
    expect(report).toMatch(/τ/);
    expect(report).toContain('ECE');
  });

  it('says so when no threshold reaches the precision target', () => {
    const scored: ScoredTurn[] = Array.from({ length: 20 }, (_, i) => ({
      id: String(i),
      conversationId: `c${i}`,
      gold: [],
      candidates: [{ trigger: 'a', cosine: 0.9, p: 0.99 }],
    }));
    expect(renderBakeoffReport([{ name: 'overconfident', scored, latenciesMs: [], kinds: new Map() }])).toContain(
      'no threshold reaches',
    );
  });
});
