import type RehypeKatex from 'rehype-katex';

type MathsOptions = Parameters<typeof RehypeKatex>[0];
type MathsTransform = ReturnType<typeof RehypeKatex>;

let maths: typeof RehypeKatex | null = null;

/**
 * Whether a message may hold maths: `$$…$$`, a ```math block, or the classes the maths plugin
 * draws. A false yes only costs the download; a false no would leave the source on screen.
 */
export const hasMaths = (content: string): boolean =>
  /\$\$|(?:`{3,}|~{3,})\s*math\b|\b(?:language-math|math-inline|math-display)\b/.test(content);

export const isMathsLoaded = (): boolean => maths !== null;

/** Fetches the maths renderer and its styles. Rejects when a download fails, so a later message can try again. */
export const loadMaths = async (): Promise<void> => {
  if (maths !== null) return;
  const [renderer] = await Promise.all([import('rehype-katex'), import('./maths-styles')]);
  maths = renderer.default;
};

/**
 * Stands in for `rehype-katex` inside streamdown, which imports it (and KaTeX, about 260 KB)
 * for every message. next.config.ts makes the swap. Streamdown keeps its processors, so this
 * looks for the renderer at each run and not when it is set up. Until `loadMaths` is done, the
 * maths stays as its source text.
 */
export default function rehypeKatexOnDemand(options?: MathsOptions): MathsTransform {
  let transform: MathsTransform | null = null;
  return (tree, file) => {
    if (maths === null) return;
    transform ??= maths(options);
    transform(tree, file);
  };
}
