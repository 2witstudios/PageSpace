// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { loadMaths } from '@/lib/markdown/maths-on-demand';
import { RichText } from '../RichText';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
// The build gives Streamdown this in place of its own maths renderer (next.config.ts).
vi.mock('streamdown', async (original) => {
  const { defaultRehypePlugins, ...rest } = await original<typeof import('streamdown')>();
  const { default: onDemand } = await import('@/lib/markdown/maths-on-demand');
  const { katex } = defaultRehypePlugins;
  return { ...rest, defaultRehypePlugins: { ...defaultRehypePlugins, katex: [onDemand, Array.isArray(katex) ? katex[1] : undefined] } };
});

const FORMULA = 'x^2 + y^2 = z^2';

// First: once the renderer is here, no message waits for it.
it('the first message with a formula shows its source, then the formula', async () => {
  const { container } = render(<RichText content={`So $$${FORMULA}$$ holds.`} />);
  expect(container.textContent).toContain(`So ${FORMULA} holds.`);
  await waitFor(() => expect(container.querySelector('.katex .katex-html')).not.toBeNull());
});

// KaTeX writes a formula twice: drawn, and as MathML for screen readers, which holds its source.
// Its classes and its stylesheet keep the second out of sight. So this runs the real Streamdown,
// the real KaTeX and the real stylesheet.
describe.each([
  ['a finished reply', {}],
  ['a reply still arriving', { isStreaming: true }],
  ["a person's message", { renderHtmlAsText: true }],
])('a formula in %s', (_, props) => {
  beforeAll(loadMaths);

  it.each([
    ['on its own lines', `$$\n${FORMULA}\n$$`],
    ['inside a sentence', `So $$${FORMULA}$$ holds.`],
    ['in a math block', `\`\`\`math\n${FORMULA}\n\`\`\``],
  ])('%s shows once, drawn', (_where, content) => {
    const { container } = render(<RichText content={content} {...props} />);
    const copy = container.querySelector('.katex .katex-mathml');
    expect(copy?.querySelector('math annotation')?.textContent?.trim()).toBe(FORMULA);
    const { position, overflow, width } = getComputedStyle(copy!);
    expect({ position, overflow, width }).toEqual({ position: 'absolute', overflow: 'hidden', width: '1px' });

    const drawn = container.querySelector('.katex .katex-html');
    expect(drawn?.querySelectorAll('.msupsub')).toHaveLength(3);
    expect(drawn?.querySelector('[style*="height"]')).not.toBeNull();
    copy!.remove();
    expect(container.textContent).not.toContain('^');
  });
});

it('scrolls a formula wider than the message inside the message', () => {
  const { container } = render(<RichText content={`$$\n${FORMULA}\n$$`} />);
  expect(container.querySelector('.katex-display')?.className).toContain('overflow-x-auto');
});

describe('what a message may not do with a formula', () => {
  it('its own HTML is still sanitized', () => {
    const { container } = render(<RichText content={'<span class="katex" style="position:fixed">a</span><img src="x" onerror="alert(1)"><script>alert(1)</script> $$x$$'} />);
    expect(container.querySelectorAll('.katex')).toHaveLength(1);
    expect(container.innerHTML).not.toMatch(/position:\s*fixed|onerror|<script/);
  });

  it('a formula makes no link and takes no class or style from its author', () => {
    const { container } = render(<RichText content={'$$\\href{javascript:alert(1)}{a} \\htmlClass{evil}{b} \\htmlStyle{position:fixed}{c}$$'} />);
    expect(container.querySelector('a, .evil, [style*="fixed"]')).toBeNull();
  });

  it('a formula cannot be larger than the limit', () => {
    const { container } = render(<RichText content={'$$\\rule{9000em}{9000em}$$'} />);
    const sizes = [...container.querySelectorAll('.katex-html [style]')].flatMap((el) => (el.getAttribute('style')!.match(/[\d.]+(?=em)/g) ?? []).map(Number));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(31);
  });

  it('a formula with a mistake shows its source, and the rest of the message stays', () => {
    const { container } = render(<RichText content={'Before $$\\frac{1$$ after'} />);
    expect(container.textContent).toMatch(/Before.*\\frac\{1.*after/);
  });
});
