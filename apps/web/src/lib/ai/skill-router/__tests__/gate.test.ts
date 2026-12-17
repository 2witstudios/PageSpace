import { describe, it, expect } from 'vitest';
import { gateDecisions, MAX_INJECTED_SKILLS } from '../gate';

const cal = { minCosine: 0.4, tau: 0.7 };

describe('gateDecisions', () => {
  it('abstains when nothing clears both thresholds', () => {
    expect(gateDecisions([{ trigger: 'a', cosine: 0.9, p: 0.5 }], cal)).toEqual([]);
    expect(gateDecisions([{ trigger: 'a', cosine: 0.2, p: 0.99 }], cal)).toEqual([]);
  });

  it('needs BOTH the stage-A cosine and the calibrated probability', () => {
    expect(gateDecisions([{ trigger: 'a', cosine: 0.4, p: 0.7 }], cal)).toEqual(['a']);
  });

  it('orders the selected skills by probability, best first', () => {
    expect(
      gateDecisions(
        [
          { trigger: 'a', cosine: 0.9, p: 0.75 },
          { trigger: 'b', cosine: 0.5, p: 0.95 },
        ],
        cal,
      ),
    ).toEqual(['b', 'a']);
  });

  it(`injects at most ${MAX_INJECTED_SKILLS} skill bodies`, () => {
    const many = ['a', 'b', 'c', 'd'].map((trigger) => ({ trigger, cosine: 0.9, p: 0.9 }));
    expect(gateDecisions(many, cal)).toHaveLength(MAX_INJECTED_SKILLS);
  });

  it('abstains entirely when no calibration exists for this decider version', () => {
    expect(gateDecisions([{ trigger: 'a', cosine: 0.99, p: 0.99 }], undefined)).toEqual([]);
  });
});
