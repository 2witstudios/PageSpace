import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('the two callers share current assistant environment discovery', () => {
  const web = join(__dirname, '../../../..');
  const read = (relative: string) => readFileSync(join(web, relative), 'utf8');

  it('neither caller has grown its own copy of the per-drive loop', () => {
    for (const file of ['lib/ai/core/sandbox-tool-eligibility.ts', 'lib/ai/tools/sandbox-tools-runtime.ts']) {
      const source = read(file);
      expect(source, file).toContain('listGlobalAssistantEnvironments');
      // The dedup lives in ONE place; a second copy here is the drift this
      // whole arrangement exists to prevent.
      expect(source, file).not.toMatch(/new Set\([^)]*map\([^)]*driveId/);
    }
  });

  it('they ask with DIFFERENT authorizers on purpose, and each says which', () => {
    // Registration-time vs call-time: the strip asks the same question the rest
    // of its module asks; the gate asks the full call-time gate.
    expect(read('lib/ai/core/sandbox-tool-eligibility.ts')).toContain('canRunCodeForSession');
    expect(read('lib/ai/tools/sandbox-tools-runtime.ts')).toContain('gateSandboxToolCall');
  });
});
