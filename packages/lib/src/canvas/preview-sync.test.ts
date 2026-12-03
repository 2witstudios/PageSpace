import { describe, expect, test } from 'vitest';
import { newestCanvasRevision, planCanvasSnapshot } from './preview-sync';

describe('Canvas snapshot decisions', () => {
  test('recognizes revision zero and never changes an open preview for an older or duplicate snapshot', () => {
    expect(newestCanvasRevision()).toBeUndefined();
    expect(newestCanvasRevision(undefined, 0)).toBe(0);
    expect(newestCanvasRevision(4, 2)).toBe(4);
    expect(newestCanvasRevision(4, 4)).toBe(4);
  });

  const editor = { revision: 6, canAdopt: true };
  const cleared = { contentRevision: 8, content: '', contentMode: 'html' as const };

  test('adopts committed empty HTML even when the frame already observed the revision', () => {
    expect(planCanvasSnapshot(cleared, 8, editor)).toEqual({ revision: 8, adopt: true });
  });

  test('ignores a delayed snapshot even when it is newer than the editor baseline', () => {
    expect(planCanvasSnapshot(cleared, 9, editor)).toEqual({ revision: 9, adopt: false });
  });

  test('advances the preview while the editor is dirty, saving, or in conflict', () => {
    expect(planCanvasSnapshot(cleared, 7, { ...editor, canAdopt: false })).toEqual({ revision: 8, adopt: false });
  });

  test('ignores a duplicate editor update and a revision-only reply', () => {
    expect(planCanvasSnapshot(cleared, 8, { ...editor, revision: 8 })).toEqual({ revision: 8, adopt: false });
    expect(planCanvasSnapshot({ contentRevision: 8 }, 7, editor)).toEqual({ revision: 8, adopt: false });
  });
});
