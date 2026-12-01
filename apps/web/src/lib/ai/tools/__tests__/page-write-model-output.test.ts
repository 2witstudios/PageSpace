import { describe, it, expect } from 'vitest';
import { toModelOutputForPageWrite } from '../page-write-model-output';
import { pageWriteTools } from '../page-write-tools';

describe('toModelOutputForPageWrite', () => {
  it('should strip oldContent/newContent but keep counts and identity', () => {
    const out = toModelOutputForPageWrite({
      success: true,
      pageId: 'p1',
      title: 'Doc',
      linesReplaced: 3,
      newLineCount: 40,
      oldContent: 'OLD-BYTES'.repeat(1000),
      newContent: 'NEW-BYTES'.repeat(1000),
    }) as { value: Record<string, unknown> };

    expect(out.value.oldContent).toBeUndefined();
    expect(out.value.newContent).toBeUndefined();
    expect(out.value.linesReplaced).toBe(3);
    expect(out.value.newLineCount).toBe(40);
    expect(out.value.pageId).toBe('p1');
  });

  it('should strip the compact diff too: the model needs the counts, not the text', () => {
    const out = toModelOutputForPageWrite({
      success: true,
      pageId: 'p1',
      newLineCount: 40,
      diff: { before: [], removed: ['OLD-BYTES'], added: ['NEW-BYTES'], after: [] },
    }) as { value: Record<string, unknown> };
    expect(out.value.diff).toBeUndefined();
    expect(out.value.newLineCount).toBe(40);
  });

  // The history cap measures the stored result, diff included, before this
  // projection drops the diff — so a result capped only for its diff must not
  // tell the model that what it reads was cut.
  it('should drop the cap marker the diff alone triggered', () => {
    const out = toModelOutputForPageWrite({
      success: true,
      pageId: 'p1',
      newLineCount: 40,
      diff: { before: [], removed: ['x\n[truncated: showing 10 of 900 chars]'], added: [], after: [] },
      truncated: true,
      originalChars: 30_000,
    }) as { value: Record<string, unknown> };
    expect(out.value).toEqual({ success: true, pageId: 'p1', newLineCount: 40 });
  });

  it('should keep the marker for a shortened array the model still sees', () => {
    const out = toModelOutputForPageWrite({
      success: true,
      nextSteps: ['a'],
      diff: { removed: [], added: [] },
      truncated: true,
      originalChars: 30_000,
      truncatedArrays: { 'diff.added': 'showing 2 of 900 items', nextSteps: 'showing 1 of 40 items' },
    }) as { value: Record<string, unknown> };
    expect(out.value.truncated).toBe(true);
    expect(out.value.truncatedArrays).toEqual({ nextSteps: 'showing 1 of 40 items' });
    expect(out.value.originalChars).toBeUndefined();
  });

  it('should pass a refusal through unchanged (no content keys to strip)', () => {
    const refusal = { success: false, error: 'Line number out of range', totalLines: 12 };
    const out = toModelOutputForPageWrite(refusal) as { value: Record<string, unknown> };
    expect(out.value).toEqual(refusal);
  });

  it('should tolerate a non-object output', () => {
    expect(() => toModelOutputForPageWrite(null)).not.toThrow();
    expect(() => toModelOutputForPageWrite('text')).not.toThrow();
  });
});

describe('replace_lines / insert_content — toModelOutput is wired to the tool', () => {
  // Deleting the `toModelOutput:` line from the tool definition would leave
  // the helper's own unit tests green while the tool went back to echoing the
  // whole before/after document to the model on every edit.
  it('replace_lines carries a toModelOutput that strips content', () => {
    const tool = pageWriteTools.replace_lines as unknown as {
      toModelOutput?: (arg: { output: unknown }) => { value: Record<string, unknown> };
    };
    expect(tool.toModelOutput, 'replace_lines must define toModelOutput').toBeTypeOf('function');

    const modelFacing = JSON.stringify(
      tool.toModelOutput!({ output: { success: true, oldContent: 'X', newContent: 'Y', newLineCount: 5 } }),
    );
    expect(modelFacing).not.toContain('oldContent');
    expect(modelFacing).not.toContain('newContent');
    expect(modelFacing).toContain('newLineCount');
  });

  it('insert_content carries a toModelOutput that strips content', () => {
    const tool = pageWriteTools.insert_content as unknown as {
      toModelOutput?: (arg: { output: unknown }) => { value: Record<string, unknown> };
    };
    expect(tool.toModelOutput, 'insert_content must define toModelOutput').toBeTypeOf('function');

    const modelFacing = JSON.stringify(
      tool.toModelOutput!({ output: { success: true, oldContent: 'X', newContent: 'Y', anchorLine: 3 } }),
    );
    expect(modelFacing).not.toContain('oldContent');
    expect(modelFacing).not.toContain('newContent');
    expect(modelFacing).toContain('anchorLine');
  });
});
