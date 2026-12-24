/**
 * When each part of the hero's Imago run appears, as data.
 *
 * HeroDemo hides exactly the elements this names and animates exactly the same
 * ones back, so a part can never be hidden and then forgotten. Counts come from
 * the rendered markup: add a tool row or a paragraph and the run stretches to fit.
 */
export type HeroPart = 'prompt' | 'tool' | 'check' | 'doc' | 'tasks-count' | 'reply';

export interface HeroStep {
  /** Matches `data-demo-part` in the markup. */
  part: HeroPart;
  /** Which element with that part, in document order. */
  index: number;
  atMs: number;
  durationMs: number;
  /** `rise` for text, `pop` for the small marks (a check, a count). */
  effect: 'rise' | 'pop';
}

/** The conversation's rows that change something else in the window. */
const EDIT_DOCUMENT_ROW = 1;
const CREATE_TASK_ROW = 2;

const FIRST_TOOL_AFTER = 450;
const BEAT = 560;
/** A mark that lands with its row reads as already done. */
const RESULT_LAG = 300;
const BLOCK_STAGGER = 60;

export function heroDemoTimeline({ tools, docBlocks, startMs }: { tools: number; docBlocks: number; startMs: number }): {
  steps: HeroStep[];
  doneMs: number;
} {
  const steps: HeroStep[] = [{ part: 'prompt', index: 0, atMs: startMs, durationMs: 280, effect: 'rise' }];
  const firstTool = startMs + FIRST_TOOL_AFTER;

  for (let i = 0; i < tools; i++) {
    const at = firstTool + i * BEAT;
    steps.push({ part: 'tool', index: i, atMs: at, durationMs: 280, effect: 'rise' });
    steps.push({ part: 'check', index: i, atMs: at + RESULT_LAG, durationMs: 300, effect: 'pop' });
    if (i === EDIT_DOCUMENT_ROW) {
      for (let n = 0; n < docBlocks; n++) {
        steps.push({ part: 'doc', index: n, atMs: at + RESULT_LAG + n * BLOCK_STAGGER, durationMs: 320, effect: 'rise' });
      }
    }
    if (i === CREATE_TASK_ROW) {
      steps.push({ part: 'tasks-count', index: 0, atMs: at + RESULT_LAG, durationMs: 400, effect: 'pop' });
    }
  }

  steps.push({ part: 'reply', index: 0, atMs: firstTool + tools * BEAT, durationMs: 280, effect: 'rise' });
  return { steps, doneMs: Math.max(...steps.map((s) => s.atMs + s.durationMs)) };
}
