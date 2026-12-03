import { z } from 'zod';
import { callDesktopFileHelper } from './exec-runner.js';
import type { FsRunner } from './fs-runner.js';

const response = z.object({
  found: z.boolean().optional(),
  contentB64: z.string().optional(),
  size: z.number().nonnegative().optional(),
  ok: z.literal(true).optional(),
  error: z.string().optional(),
}).strict();

export function createDesktopFsRunner(
  executable: string,
  folder: { root: string; rootDevice: string; rootInode: string },
  signal: AbortSignal,
): FsRunner {
  async function run(action: 'fs-read' | 'fs-write', path: string, input: object) {
    const prefix = `${folder.root}/`;
    if (!path.startsWith(prefix)) return { error: 'Path is outside the approved folder.' };
    const payload = JSON.stringify({ ...input, ...folder, path: path.slice(prefix.length) });
    const result = await callDesktopFileHelper(executable, action, payload, signal);
    if (result !== null) {
      try {
        const parsed = response.safeParse(JSON.parse(result));
        if (parsed.success) return parsed.data;
      } catch {
        // The native helper can exit early during shutdown.
      }
    }
    return { error: 'Could not complete the operation inside the approved folder.' };
  }

  return {
    async read(request, { maxContentBytes }) {
      const [path, ...rest] = request.paths;
      if (request.op !== 'fs_read' || path === undefined) return { kind: 'error', error: 'Expected a file read.' };
      if (rest.length) return { kind: 'unsupported', reason: 'multi_path_read' };
      const reply = await run('fs-read', path, { maxContentBytes });
      if (reply.size !== undefined) return { kind: 'too_large', size: reply.size, maxContentBytes };
      if (reply.found === false) return { kind: 'read', found: false };
      if (reply.found && reply.contentB64 !== undefined) return { kind: 'read', found: true, contentB64: reply.contentB64 };
      return { kind: 'error', error: reply.error ?? 'Unexpected file read result.' };
    },
    async write(request, files) {
      if (request.op !== 'fs_write' || request.paths.length !== files.length) {
        return { kind: 'write', ok: false, error: 'Expected one file payload per path.' };
      }
      for (const [index, path] of request.paths.entries()) {
        const file = files[index];
        if (!file) return { kind: 'write', ok: false, error: 'Missing file payload.' };
        const reply = await run('fs-write', path, file);
        if (!reply.ok) return { kind: 'write', ok: false, error: reply.error ?? 'Unexpected file write result.' };
      }
      return { kind: 'write', ok: true };
    },
  };
}
