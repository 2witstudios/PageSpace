import { describe, expect, it } from 'vitest';
import { heroDemoTimeline, type HeroStep } from '../hero-demo-timeline';

const LANDED = 2000;
const build = (counts = { tools: 4, docBlocks: 6 }) => heroDemoTimeline({ ...counts, startMs: LANDED });
const of = (steps: readonly HeroStep[], part: HeroStep['part'], index = 0) => {
  const step = steps.find((s) => s.part === part && s.index === index);
  if (!step) throw new Error(`no ${part}[${index}] step`);
  return step;
};
const end = (s: HeroStep) => s.atMs + s.durationMs;

describe('heroDemoTimeline', () => {
  it('should wait for the window to land before anything moves', () => {
    expect(Math.min(...build().steps.map((s) => s.atMs))).toBe(LANDED);
  });

  it('should ask first, then run the tools in order, then reply', () => {
    const { steps } = build();
    const order = [of(steps, 'prompt'), ...[0, 1, 2, 3].map((i) => of(steps, 'tool', i)), of(steps, 'reply')].map((s) => s.atMs);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(new Set(order).size).toBe(order.length);
  });

  it('should tick each tool after its row appears, so no row arrives already done', () => {
    const { steps } = build();
    for (const i of [0, 1, 2, 3]) {
      expect(of(steps, 'check', i).atMs).toBeGreaterThan(of(steps, 'tool', i).atMs);
    }
  });

  it('should write the open page only once the edit tool has started, one block after another', () => {
    const { steps } = build();
    const blocks = [0, 1, 2, 3, 4, 5].map((i) => of(steps, 'doc', i).atMs);
    expect(blocks[0]).toBeGreaterThan(of(steps, 'tool', 1).atMs);
    expect(blocks).toEqual([...blocks].sort((a, b) => a - b));
  });

  it('should count the new tasks on the rail once the task tool has started', () => {
    const { steps } = build();
    expect(of(steps, 'tasks-count').atMs).toBeGreaterThan(of(steps, 'tool', 2).atMs);
  });

  it('should name each element once, so nothing is hidden twice or animated twice', () => {
    const keys = build().steps.map((s) => `${s.part}:${s.index}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('should be done only after the last step has finished', () => {
    const { steps, doneMs } = build();
    expect(doneMs).toBeGreaterThanOrEqual(Math.max(...steps.map(end)));
  });

  it('should follow the markup when it holds fewer rows or blocks', () => {
    const { steps, doneMs } = build({ tools: 1, docBlocks: 0 });
    expect(steps.filter((s) => s.part === 'tool')).toHaveLength(1);
    expect(steps.some((s) => s.part === 'doc' || s.part === 'tasks-count')).toBe(false);
    expect(doneMs).toBeGreaterThan(LANDED);
  });
});
