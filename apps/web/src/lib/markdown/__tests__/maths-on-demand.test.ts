import type rehypeKatex from 'rehype-katex';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Transform = ReturnType<typeof rehypeKatex>;
type Tree = Parameters<Transform>[0];
// Only written to when a formula can't be drawn.
const file = { message: vi.fn() } as unknown as Parameters<Transform>[1];

const mathsTree = (): Tree => ({
  type: 'root',
  children: [{
    type: 'element', tagName: 'p', properties: {},
    children: [{ type: 'element', tagName: 'code', properties: { className: ['language-math', 'math-inline'] }, children: [{ type: 'text', value: 'x^2' }] }],
  }],
});

describe('maths on demand', () => {
  beforeEach(() => { vi.resetModules(); });

  it('leaves the source in place until the renderer is loaded, then the same processor draws it', async () => {
    const { default: rehypeKatexOnDemand, isMathsLoaded, loadMaths } = await import('../maths-on-demand');
    const transform = rehypeKatexOnDemand({ errorColor: 'red' });

    const before = mathsTree();
    transform(before, file);
    expect(isMathsLoaded()).toBe(false);
    expect(before).toEqual(mathsTree());

    await loadMaths();
    const after = mathsTree();
    transform(after, file);
    expect(isMathsLoaded()).toBe(true);
    expect(JSON.stringify(after)).toContain('"katex"');
  });

  it.each([
    ['a formula', 'so $$x^2$$ grows', true],
    ['a maths block', '```math\nx^2\n```', true],
    ['a maths block with a space', '~~~ math\nx^2\n~~~', true],
    ['raw maths markup', '<span class="math-inline">x</span>', true],
    ['a price', 'it costs $5 or $6', false],
    ['the word', 'I like math and code: ```ts\nlet a\n```', false],
  ])('%s: %j needs maths: %s', async (_name, content, expected) => {
    const { hasMaths } = await import('../maths-on-demand');
    expect(hasMaths(content)).toBe(expected);
  });
});
