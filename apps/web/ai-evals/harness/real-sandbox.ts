/**
 * A scenario's sandbox, for real (`realSandbox: true` in its agent block): `bash` and
 * the file tools run in an empty directory of the run's own, under the same macOS
 * `sandbox-exec` profile as the callable-tools eval (no network, no reads of the home
 * directory, writes confined). Every other tool still goes to the scenario's fixtures.
 *
 * It exists because "did the agent really test the tool?" cannot be judged on a canned
 * answer: a fixture prints the same total whatever script and example the agent wrote.
 * macOS only; `scripts/ai-evals.ts` skips these scenarios elsewhere.
 */
import { closeSync, constants, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { HermeticExecutor } from '../../src/lib/ai/evals/replay-surface';
import { sandboxExec, wsPath } from '../callable-tools/sandbox';

const ENVIRONMENT = { id: 'env_self_000000000000000000', label: 'This conversation' };
const failed = (error: string) => ({ success: false as const, error, environment: ENVIRONMENT });

/**
 * One open file for the whole operation, never through a link: a command left running
 * in the sandbox cannot swap the path between the check, the read and the write.
 */
function withFile<T>(at: string, flags: number, work: (fd: number) => T): T {
  const fd = openSync(at, flags | constants.O_NOFOLLOW, 0o644);
  try {
    return work(fd);
  } finally {
    closeSync(fd);
  }
}

export interface RealSandbox {
  execute: HermeticExecutor;
  dispose: () => void;
}

export function withRealSandbox(fixtures: HermeticExecutor, exec: typeof sandboxExec = sandboxExec): RealSandbox {
  const root = mkdtempSync(join(tmpdir(), 'ai-eval-sandbox-'));
  const real = realpathSync(root);

  const run = (toolName: string, args: Record<string, unknown>): unknown => {
    const path = String(args.path ?? '');
    switch (toolName) {
      case 'bash': {
        const cwd = typeof args.cwd === 'string' ? wsPath(root, args.cwd) : null;
        const command = cwd ? `cd '${cwd}' && ${String(args.command)}` : String(args.command);
        const result = exec(root, command, typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined);
        // The product's root is /workspace; the host path is nobody's business.
        const shown = result.success
          ? { ...result, stdout: result.stdout.replaceAll(real, '/workspace'), stderr: result.stderr.replaceAll(real, '/workspace') }
          : result;
        return { ...shown, environment: ENVIRONMENT };
      }
      case 'writeFile': {
        const at = wsPath(root, path);
        const content = String(args.content ?? '');
        mkdirSync(dirname(at), { recursive: true });
        withFile(at, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, (fd) => writeFileSync(fd, content));
        return { success: true, path, bytesWritten: Buffer.byteLength(content), environment: ENVIRONMENT };
      }
      case 'readFile': {
        const content = withFile(wsPath(root, path), constants.O_RDONLY, (fd) => readFileSync(fd, 'utf8'));
        return { success: true, path, content, totalLines: content.split('\n').length, environment: ENVIRONMENT };
      }
      default: {
        const oldString = String(args.oldString ?? '');
        return withFile(wsPath(root, path), constants.O_RDWR, (fd) => {
          const parts = readFileSync(fd, 'utf8').split(oldString);
          const replacements = parts.length - 1;
          if (!oldString || replacements === 0) return failed('oldString was not found in the file');
          if (replacements > 1 && args.replaceAll !== true) return failed('oldString is not unique in the file');
          const next = Buffer.from(parts.join(String(args.newString ?? '')));
          ftruncateSync(fd, 0);
          writeSync(fd, next, 0, next.length, 0);
          return { success: true, path, replacements, environment: ENVIRONMENT };
        });
      }
    }
  };

  return {
    execute: (call) => {
      if (!['bash', 'writeFile', 'readFile', 'editFile'].includes(call.toolName)) return fixtures(call);
      try {
        return run(call.toolName, (call.input ?? {}) as Record<string, unknown>);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return failed(`File not found: ${String((call.input as { path?: unknown } | null)?.path)}`);
        return failed(error instanceof Error ? error.message : String(error));
      }
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}
