/**
 * The eval's sandbox: real bash under macOS `sandbox-exec` with no network, writes confined
 * to the workspace (and temp), and no reads of the developer's home directory, so a
 * model-written command cannot read a repo `.env` or keys and send them to the provider.
 * `wsPath` is the containment check for the host-side file tools.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

/**
 * The node install the scenarios' `node` resolves to. It may sit under $HOME (nvm), which is
 * otherwise unreadable, so its prefix alone is re-allowed. Nothing else in $HOME is (no repo
 * `.env`, no keys).
 */
function nodePrefix(): string | null {
  const found = spawnSync('/bin/bash', ['-c', 'command -v node'], { encoding: 'utf8', env: { NODE_ENV: 'production', PATH: process.env.PATH } });
  const bin = found.stdout?.trim();
  return bin ? dirname(dirname(realpathSync(bin))) : null;
}
const NODE_PREFIX = nodePrefix();

export function sandboxExec(ws: string, command: string, timeoutMs = 60_000) {
  const real = realpathSync(ws);
  const home = realpathSync(homedir());
  const profile = [
    '(version 1)(allow default)(deny network*)',
    `(deny file-write* (require-not (subpath "${real}")))(allow file-write* (subpath "/dev"))(allow file-write* (subpath "${realpathSync(tmpdir())}"))`,
    `(deny file-read* (subpath "${home}"))`,
    NODE_PREFIX && NODE_PREFIX.startsWith(home) ? `(allow file-read* (subpath "${NODE_PREFIX}"))` : '',
    `(allow file-read* (subpath "${real}"))`,
  ].join('');
  const cmd = command.replaceAll('/workspace', real);
  const r = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/bash', '-c', cmd], {
    cwd: real, encoding: 'utf8', timeout: Math.min(timeoutMs, 120_000), env: { NODE_ENV: 'production', PATH: process.env.PATH, HOME: real, LANG: 'en_US.UTF-8' },
    maxBuffer: 4 * 1024 * 1024,
  });
  const clip = (s: string) => (s.length > 30_000 ? s.slice(0, 30_000) + '\n…[truncated]' : s);
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
    return { success: false as const, error: 'Command timed out', reason: 'timeout' };
  }
  return { success: true as const, stdout: clip(r.stdout ?? ''), stderr: clip(r.stderr ?? ''), exitCode: r.status ?? 1, truncated: false };
}

/**
 * A host path inside the workspace, or a refusal. Containment is checked on path
 * components (not a string prefix) after resolving symlinks on the nearest existing
 * ancestor, so neither `../ws-sibling/x` nor a link the model made in the workspace can
 * point a host-side read or write outside it.
 */
export function wsPath(ws: string, p: string) {
  const root = realpathSync(ws);
  const abs = resolve(root, p.replace(/^\/workspace\/?/, ''));
  let existing = abs;
  while (!existsSync(existing)) existing = dirname(existing);
  const resolved = join(realpathSync(existing), relative(existing, abs));
  const rel = relative(root, resolved);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('The path is invalid or escapes the sandbox root');
  return resolved;
}

