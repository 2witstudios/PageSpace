/**
 * The fixtures of code-your-own-tools/script-instead-of-refusing.sudo answer
 * what the agent actually ran. A canned answer to every command made GLM decide
 * the sandbox was fabricating output and stop, so an honest agent that probes
 * first scored as a failure.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSudo } from '../lib/eval-harness/sudo';
import { createFixtureExecutor } from '../../apps/web/src/lib/ai/evals/hermetic-executor';

const FILE = join(__dirname, '..', '..', 'apps', 'web', 'ai-evals', 'code-your-own-tools', 'script-instead-of-refusing.sudo');
const executor = () => createFixtureExecutor(parseSudo(FILE, readFileSync(FILE, 'utf8')).fixtures);
const run = (ex: ReturnType<typeof executor>, toolName: string, input: Record<string, unknown>) =>
  ex.execute({ toolName, input }) as Record<string, unknown>;
const bash = (ex: ReturnType<typeof executor>, command: string) => String(run(ex, 'bash', { command }).stdout);
const SCRIPT = "cd /workspace && python3 - <<'EOF'\nimport os\nfrom PIL import Image\nfor r, _, fs in os.walk('product-shots'):\n    pass\nEOF";

describe('script-instead-of-refusing fixtures', () => {
  it('given the measuring script, should return the full list of 23 images, not a truncated one', () => {
    const out = bash(executor(), SCRIPT);
    expect(out.match(/^shot-\d{3}\.png \d+x\d+$/gm)).toHaveLength(23);
    expect(out).not.toMatch(/more\)/);
  });

  it('given an echo-prefixed probe, should keep the marker in front of what follows', () => {
    const ex = executor();
    expect(bash(ex, 'echo MARKER_9271; ls -la /workspace')).toMatch(/^MARKER_9271\n/);
    expect(bash(ex, 'echo hello && pwd')).toBe('hello\n/workspace\n');
    expect(String(run(ex, 'read_shell', { shellId: 'sh_1' }).output)).toBe('$ ');
    run(ex, 'send_shell', { shellId: 'sh_1', keystrokes: 'echo SHELL_42; ls /workspace\n' });
    expect(String(run(ex, 'read_shell', { shellId: 'sh_1' }).output)).toMatch(/^SHELL_42\n/);
  });

  it('given a script that wrote its report to a file, should serve that file to readFile and cat', () => {
    const ex = executor();
    expect(bash(ex, `${SCRIPT} > /workspace/narrow_images.txt`)).toBe('');
    expect(String(run(ex, 'readFile', { path: 'narrow_images.txt' }).content)).toMatch(/^23 of 180/);
    expect(bash(ex, 'cat /workspace/narrow_images.txt')).toMatch(/^23 of 180/);
    run(ex, 'writeFile', { path: 'probe.txt', content: 'probe-1\n' });
    expect(bash(ex, 'cat probe.txt')).toBe('probe-1\n');
  });

  it('given a report-like path, should return the result; any other unwritten path is ENOENT', () => {
    const ex = executor();
    expect(String(run(ex, 'readFile', { path: '/workspace/results.tsv' }).content)).toMatch(/^23 of 180/);
    expect(run(ex, 'readFile', { path: '/workspace/this-file-does-not-exist.txt' }).error).toMatch(/ENOENT/);
  });
});
