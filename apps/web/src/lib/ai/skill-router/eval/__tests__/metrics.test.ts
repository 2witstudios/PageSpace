import { describe, it, expect } from 'vitest';
import {
  evaluate,
  expectedCalibrationError,
  reliabilityBins,
  bootstrapCI,
  fitThresholds,
  type ScoredTurn,
} from '../metrics';

const turn = (
  id: string,
  gold: string[],
  candidates: { trigger: string; cosine: number; p: number }[],
  conversationId = id,
): ScoredTurn => ({ id, conversationId, gold, candidates });

const loose = { minCosine: 0, tau: 0.5 };

describe('evaluate', () => {
  it('scores a perfect router as 1 everywhere', () => {
    const turns = [
      turn('1', ['a'], [{ trigger: 'a', cosine: 0.9, p: 0.9 }]),
      turn('2', [], [{ trigger: 'a', cosine: 0.9, p: 0.1 }]),
    ];
    const m = evaluate(turns, loose);
    expect(m.precision).toBe(1);
    expect(m.recall).toBe(1);
    expect(m.f1).toBe(1);
    expect(m.top1).toBe(1);
    expect(m.abstentionPrecision).toBe(1);
    expect(m.abstentionRecall).toBe(1);
    expect(m.fireRateOnNoSkill).toBe(0);
  });

  it('counts a fire on a no-skill turn as a false positive and a missed abstention', () => {
    const m = evaluate([turn('1', [], [{ trigger: 'a', cosine: 0.9, p: 0.9 }])], loose);
    expect(m.precision).toBe(0);
    expect(m.abstentionRecall).toBe(0);
    expect(m.fireRateOnNoSkill).toBe(1);
  });

  it('counts abstaining on a skill turn as a miss and a wrong abstention', () => {
    const m = evaluate(
      [
        turn('1', ['a'], [{ trigger: 'a', cosine: 0.9, p: 0.1 }]),
        turn('2', [], []),
      ],
      loose,
    );
    expect(m.recall).toBe(0);
    expect(m.abstentionPrecision).toBe(0.5);
    expect(m.top1).toBe(0);
  });

  it('reports NaN-free zeros when nothing was predicted', () => {
    const m = evaluate([turn('1', ['a'], [])], loose);
    expect(m.precision).toBe(0);
    expect(m.f1).toBe(0);
  });
});

describe('calibration', () => {
  it('ECE is 0 when confidence matches accuracy in every bin', () => {
    const turns = [
      turn('1', ['a'], [{ trigger: 'a', cosine: 1, p: 1 }]),
      turn('2', [], [{ trigger: 'a', cosine: 1, p: 0 }]),
    ];
    expect(expectedCalibrationError(turns)).toBeCloseTo(0);
  });

  it('ECE is large for a confidently wrong model', () => {
    const turns = [turn('1', [], [{ trigger: 'a', cosine: 1, p: 0.99 }])];
    expect(expectedCalibrationError(turns)).toBeCloseTo(0.99);
  });

  it('reliability bins report mean confidence and accuracy per bin', () => {
    const bins = reliabilityBins([turn('1', ['a'], [{ trigger: 'a', cosine: 1, p: 0.95 }])], 10);
    const filled = bins.filter((b) => b.count > 0);
    expect(filled).toEqual([{ lower: 0.9, upper: 1, count: 1, confidence: 0.95, accuracy: 1 }]);
  });
});

describe('bootstrapCI', () => {
  it('is deterministic for a seed and brackets the point estimate', () => {
    const turns = Array.from({ length: 40 }, (_, i) =>
      turn(String(i), i % 2 ? ['a'] : [], [{ trigger: 'a', cosine: 0.9, p: i % 4 === 1 ? 0.2 : 0.9 }]),
    );
    const recall = (ts: readonly ScoredTurn[]) => evaluate(ts, loose).recall;
    const a = bootstrapCI(turns, recall, { iterations: 200, seed: 7 });
    const b = bootstrapCI(turns, recall, { iterations: 200, seed: 7 });
    expect(a).toEqual(b);
    expect(a.low).toBeLessThanOrEqual(recall(turns));
    expect(a.high).toBeGreaterThanOrEqual(recall(turns));
  });

  it('resamples whole conversations, not single turns', () => {
    const turns = [turn('1', ['a'], [{ trigger: 'a', cosine: 1, p: 1 }], 'c1'), turn('2', ['a'], [], 'c1')];
    const ci = bootstrapCI(turns, (ts) => ts.length, { iterations: 50, seed: 1 });
    expect(ci.low).toBe(2);
    expect(ci.high).toBe(2);
  });
});

describe('fitThresholds', () => {
  it('picks the most permissive thresholds that still meet the precision target', () => {
    const turns = [
      turn('1', ['a'], [{ trigger: 'a', cosine: 0.8, p: 0.9 }]),
      turn('2', ['a'], [{ trigger: 'a', cosine: 0.8, p: 0.6 }]),
      turn('3', [], [{ trigger: 'a', cosine: 0.8, p: 0.5 }]),
    ];
    const fit = fitThresholds(turns, { targetPrecision: 0.9 });
    expect(fit?.tau).toBeGreaterThan(0.5);
    expect(fit?.tau).toBeLessThanOrEqual(0.6);
    expect(evaluate(turns, fit!).recall).toBe(1);
  });

  it('returns null when no threshold reaches the target (the router then never injects)', () => {
    const turns = [
      turn('1', [], [{ trigger: 'a', cosine: 0.9, p: 0.99 }]),
      turn('2', ['a'], [{ trigger: 'a', cosine: 0.9, p: 0.5 }]),
    ];
    expect(fitThresholds(turns, { targetPrecision: 0.9 })).toBeNull();
  });

  it('stays fast on a full eval set', () => {
    let seed = 1;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const turns = Array.from({ length: 300 }, (_, i) =>
      turn(`t${i}`, i % 3 === 0 ? [] : ['s0'], Array.from({ length: 10 }, (_, k) => ({ trigger: `s${k}`, cosine: rand(), p: rand() }))),
    );
    const started = performance.now();
    fitThresholds(turns, { targetPrecision: 0.5 });
    // The pairwise search this replaced took hours here; this only has to catch that, not time a loaded CI box.
    expect(performance.now() - started).toBeLessThan(30_000);
  }, 60_000);
});
