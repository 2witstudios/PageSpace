import { describe, expect, it } from 'vitest';
import { computeFileDiff } from '@pagespace/lib/utils/compact-line-diff';
import { capToolOutput } from '@pagespace/lib/ai/tool-output-cap';
import { toModelOutputForSandboxFile } from '../sandbox-file-output';

const diff = computeFileDiff('a\n', 'b\n');

describe('toModelOutputForSandboxFile — a write', () => {
  it('keeps the diff, which is for the card, from the model', () => {
    expect(toModelOutputForSandboxFile({ success: true, path: 'a', bytesWritten: 2, created: false, diff })).toEqual({
      type: 'json',
      value: { success: true, path: 'a', bytesWritten: 2, created: false },
    });
  });

  it('keeps out a diff the history cap already cut, and its cap marker', () => {
    const big = computeFileDiff('', Array.from({ length: 900 }, (_, i) => `line ${i}`).join('\n'));
    const capped = capToolOutput({ success: true, path: 'a', replacements: 1, diff: big }, 1_000);
    expect(toModelOutputForSandboxFile(capped)).toEqual({ type: 'json', value: { success: true, path: 'a', replacements: 1 } });
  });

  it('leaves another tool’s own diff field alone', () => {
    const output = { success: true, diff: 'diff --git a/x b/x' };
    expect(toModelOutputForSandboxFile(output)).toEqual({ type: 'json', value: output });
  });
});
