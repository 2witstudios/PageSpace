import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertSameStepCap, DEFAULT_EVAL_MAX_STEPS, resolveMaxSteps } from '../lib/eval-harness/max-steps';

const PRODUCT = join(__dirname, '..', '..', 'apps', 'web', 'src', 'lib', 'ai', 'core', 'run-agent-with-retry.ts');

describe('eval step cap', () => {
  it('defaults to the production AGENT_MAX_STEPS', () => {
    const m = /export const AGENT_MAX_STEPS = (\d+);/.exec(readFileSync(PRODUCT, 'utf8'));
    expect(m).not.toBeNull();
    expect(DEFAULT_EVAL_MAX_STEPS).toBe(Number(m?.[1]));
  });

  it('lets --max-steps override the default, and rejects a non-positive or non-integer cap', () => {
    expect(resolveMaxSteps(undefined)).toBe(DEFAULT_EVAL_MAX_STEPS);
    expect(resolveMaxSteps('12')).toBe(12);
    expect(() => resolveMaxSteps('0')).toThrow(/positive integer/);
    expect(() => resolveMaxSteps('abc')).toThrow(/positive integer/);
  });

  it('refuses to resume a variant directory recorded with a different cap', () => {
    expect(() => assertSameStepCap('out/master', { maxSteps: 12 }, 12)).not.toThrow();
    expect(() => assertSameStepCap('out/master', undefined, 100)).not.toThrow();
    expect(() => assertSameStepCap('out/master', { maxSteps: 12 }, 100)).toThrow(/out\/master.*12.*100/);
  });
});
