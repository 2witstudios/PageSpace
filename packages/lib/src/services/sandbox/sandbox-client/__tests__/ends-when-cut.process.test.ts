/**
 * The real script under real shells: a finished command must look exactly as it does without it, and a cut one must
 * leave nothing running. Runs with the system's `sh` and with `dash` where there is one. A computer without `setsid`
 * (macOS) gets a stand-in, so the same cases run there; CI uses the real one.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { relayLaunch } from '../../../../agent-accounts/script-relay/guest-stub';
import { runRelaySession } from '../../../../agent-accounts/script-relay/run-relay-session';
import { endingWhenCut } from '../ends-when-cut';
import { spawnWithSelfHealingCwd } from '../sprites';

const root = mkdtempSync(join(tmpdir(), 'ends-when-cut-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const which = (name: string) => spawnSync('/bin/sh', ['-c', `command -v ${name}`]).stdout.toString().trim();
const hasSetsid = which('setsid') !== '';
// The stand-in is only for macOS. On Linux, where sandboxes run, these cases say nothing without the real one.
if (process.platform === 'linux' && !hasSetsid) throw new Error('setsid (util-linux) is needed for these tests');

/** A folder that comes first on the PATH: `sh` is `shell`, `setsid` exists, and `own` programs replace the usual ones. */
function binFor(shell: string, own: Record<string, string> = {}): string {
  const bin = mkdtempSync(join(root, 'bin-'));
  symlinkSync(shell, join(bin, 'sh'));
  if (!hasSetsid) {
    writeFileSync(join(bin, 'setsid'), '#!/usr/bin/perl\nuse POSIX; POSIX::setsid() != -1 or die "setsid: $!"; exec { $ARGV[0] } @ARGV; exit 127;\n');
    chmodSync(join(bin, 'setsid'), 0o755);
  }
  for (const [name, body] of Object.entries(own)) writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return bin;
}

const shells = [...new Set(['/bin/sh', which('dash'), which('bash')].filter((path) => path !== '').map((path) => realpathSync(path)))];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function until(what: () => boolean, ms = 8_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await pause(25)) if (what()) return true;
  return what();
}

interface Run { code: number | null; signal: string | null; stdout: string; stderr: string }

describe.each(shells)(`endingWhenCut under %s, setsid: ${which('setsid') || 'a stand-in'}`, (shell) => {
  const env = { PATH: `${binFor(shell)}:${process.env.PATH}`, HOME: root, GREETING: "it's $HOME", limit: 'mine', kind: 'mine', group: 'mine', watch: 'mine', value: 'mine', n: 'mine', f: 'mine' };
  const launch = (file: string, args: string[], runEnv: Record<string, string> = env) => spawn(file, args, { cwd: root, env: runEnv, stdio: ['pipe', 'pipe', 'pipe'] });

  function collect(child: ReturnType<typeof launch>, input?: string): Promise<Run> {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    if (input !== undefined) { child.stdin.on('error', () => undefined); child.stdin.end(input); }
    return new Promise((resolve) => child.on('exit', (code, signal) => setTimeout(() => resolve({
      code, signal, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString(),
    }), 30)));
  }

  const plain = (script: string, args: string[] = []): [string, string[]] => ['sh', ['-c', script, 'sh', ...args]];
  function cuttable(script: string, args: string[] = [], timeoutMs = 60_000): [string, string[]] {
    const run = endingWhenCut({ command: 'sh', args: ['-c', script, 'sh', ...args], timeoutMs });
    return [run.command, run.args];
  }

  it.each([
    ['output on both streams and a code', 'echo out; echo err >&2; exit 7', [], undefined],
    ['success', 'printf "no newline"', [], undefined],
    ['a code above 128', 'exit 137', [], undefined],
    ['stdin to the end', 'cat; echo "end $?"', [], 'one\ntwo'],
    ['stdin it does not read', 'echo done', [], 'x'.repeat(200_000)],
    ['quoting', 'for a in "$@"; do printf "[%s]" "$a"; done', ["it's", '$(id)', '`id`', '"', '*', 'a\nb', '', '-x', '\\'], undefined],
    ['the folder and the environment', 'pwd; env | grep -v "^_=\\|^SHLVL=\\|^PWD=\\|^OLDPWD=" | sort', [], undefined],
    ['nothing extra open', 'for fd in 3 4 5; do (: >&$fd) 2>/dev/null && echo "open $fd"; done; echo ok', [], undefined],
    ['a command that is not there', 'no-such-command-here 2>/dev/null; echo "$?"', [], undefined],
    ['interrupts are not ignored', '(kill -INT $(exec sh -c \'echo $PPID\'); echo ignored); echo after', [], undefined],
    ['a large output', 'i=0; while [ $i -lt 20000 ]; do echo "line $i of a longer output"; i=$((i+1)); done', [], undefined],
  ])('a finished command looks the same: %s', async (_what, script, args, input) => {
    const [expected, actual] = await Promise.all([
      collect(launch(...plain(script, args)), input),
      collect(launch(...cuttable(script, args)), input),
    ]);
    expect(actual).toEqual(expected);
  });

  it('a command ended by a signal reports 128 plus the signal, and says nothing of its own', async () => {
    expect(await collect(launch(...cuttable('kill -KILL $$')))).toEqual({ code: 137, signal: null, stdout: '', stderr: '' });
  });

  it('works inside the wrapper that makes and enters the folder', async () => {
    const folder = join(root, `made ${shell.split('/').join('-')}`);
    const { command, args } = endingWhenCut({ command: 'pwd', timeoutMs: 60_000 });
    const run = await collect(launch(...spawnWithSelfHealingCwd({ command, args, cwd: folder })));
    expect([run.code, run.stdout.trim().endsWith(folder)]).toEqual([0, true]);
  });

  it('without setsid the command is run as it is', async () => {
    const bin = mkdtempSync(join(root, 'bare-'));
    symlinkSync(shell, join(bin, 'sh'));
    const run = await collect(launch(join(bin, 'sh'), cuttable('echo out; echo err >&2; exit 7')[1], { ...env, PATH: bin }));
    expect(run).toEqual({ code: 7, signal: null, stdout: 'out\n', stderr: 'err\n' });
  });

  it('with a setsid that does not work the command is run as it is', async () => {
    const PATH = `${binFor(shell, { setsid: 'echo broken >&2; exit 1' })}:${process.env.PATH}`;
    const run = await collect(launch(...cuttable('echo out; echo err >&2; exit 7'), { ...env, PATH }));
    expect(run).toEqual({ code: 7, signal: null, stdout: 'out\n', stderr: 'err\n' });
  });

  it('a watcher that cannot start holds nothing up', async () => {
    const real = hasSetsid ? which('setsid') : join(binFor(shell), 'setsid');
    const PATH = `${binFor(shell, { setsid: `case "$3" in 'echo "$$"'*) exit 1;; esac; exec '${real}' "$@"` })}:${process.env.PATH}`;
    const run = await collect(launch(...cuttable('echo out; exit 7'), { ...env, PATH }));
    expect(run).toEqual({ code: 7, signal: null, stdout: 'out\n', stderr: '' });
  });

  it.concurrent.each([
    ['is missing', 'exit 127'],
    ['always fails', 'exit 1'],
    ['is always killed', '/bin/sleep 0.1; kill -KILL $$'],
  ])('a healthy command goes on when the sleep of the watcher %s', async (_what, sleep) => {
    const PATH = `${binFor(shell, { sleep })}:${process.env.PATH}`;
    const run = await collect(launch(...cuttable('/bin/sleep 3; echo out; exit 4', [], 1), { ...env, PATH }));
    expect(run).toEqual({ code: 4, signal: null, stdout: 'out\n', stderr: '' });
  }, 20_000);

  it.concurrent('sleeps that are killed during a run make the watcher neither give up nor hurry', async () => {
    const count = join(mkdtempSync(join(root, 'sleeps-')), 'n');
    const sleep = `echo x >> '${count}'; [ "$(wc -l < '${count}')" -gt 8 ] || kill -KILL $$; exec /bin/sleep "$@"`;
    const PATH = `${binFor(shell, { sleep })}:${process.env.PATH}`;
    const from = Date.now();
    const run = await collect(launch(...cuttable('/bin/sleep 300', [], 1), { ...env, PATH }));
    expect(run.code).toBe(137);
    expect(Date.now() - from).toBeGreaterThan(6_000);
  }, 30_000);

  it('a kill at any moment after the start leaves nothing running, also one of the whole starting group', async () => {
    const notes = mkdtempSync(join(root, 'moments-'));
    const script = 'echo $$ > "$1.new"; mv "$1.new" "$1"; exec /bin/sleep 300';
    for (const wholeGroup of [true, false]) {
      await Promise.all(Array.from({ length: 40 }, async (_, i) => {
        await pause(i * 40);
        const [file, args] = cuttable(script, [join(notes, `${wholeGroup}-${i}`)]);
        const child = spawn(file, args, { cwd: root, env, stdio: 'ignore', detached: true });
        await pause(i * 4);
        process.kill(wholeGroup ? -child.pid! : child.pid!, 'SIGKILL');
      }));
    }
    await pause(3_000);
    const pids = readdirSync(notes).filter((name) => !name.endsWith('.new')).map((name) => Number(readFileSync(join(notes, name), 'utf8')));
    const left = pids.filter(isAlive);
    for (const pid of left) process.kill(pid, 'SIGKILL');
    expect(pids.length).toBeGreaterThan(0);
    expect(left).toEqual([]);
  }, 40_000);

  /** A command that starts a program in the background and notes who is who. */
  async function started(rest: string, timeoutMs?: number) {
    const note = join(mkdtempSync(join(root, 'run-')), 'pids');
    const child = launch(...cuttable('sleep 300 >/dev/null 2>&1 </dev/null & echo "$$ $!" > "$1.new"; mv "$1.new" "$1"; ' + rest, [note], timeoutMs));
    const ended = collect(child);
    expect(await until(() => existsSync(note))).toBe(true);
    const [command, background] = readFileSync(note, 'utf8').trim().split(' ').map(Number);
    return { child, ended, command, background };
  }

  it.concurrent('a program left in the background goes on after a normal finish', async () => {
    const { ended, background } = await started('exit 3');
    expect((await ended).code).toBe(3);
    await pause(2_500);
    expect(isAlive(background)).toBe(true);
    process.kill(background, 'SIGKILL');
  }, 20_000);

  it.concurrent('killing the run ends the command and what it left in the background', async () => {
    const { child, command, background } = await started('sleep 300');
    child.kill('SIGKILL');
    expect(await until(() => !isAlive(command) && !isAlive(background))).toBe(true);
  }, 20_000);

  it.concurrent('without any kill the machine ends it a little after the limit', async () => {
    const { ended, command, background } = await started('sleep 300', 1);
    await pause(3_000);
    expect([isAlive(command), isAlive(background)]).toEqual([true, true]);
    expect((await ended).code).toBe(137);
    expect(await until(() => !isAlive(command) && !isAlive(background))).toBe(true);
  }, 30_000);

  it.concurrent('a script that uses accounts: what it leaves in the background survives a normal finish, and ends with a cut', async () => {
    async function relayed(rest: string, timeoutMs: number) {
      const note = join(mkdtempSync(join(root, 'relay-')), 'pid');
      const stub = relayLaunch(`sleep 300 >/dev/null 2>&1 & echo $! > '${note}'; echo out; ${rest}`);
      const { command, args } = endingWhenCut({ command: stub.cmd, args: stub.args, timeoutMs });
      const child = launch(command, args);
      const result = await runRelaySession({
        exec: {
          write: (data) => void child.stdin.write(data),
          onStdout: (listener) => void child.stdout.on('data', listener),
          onStderr: (listener) => void child.stderr.on('data', listener),
          onExit: (listener) => void child.on('exit', (code) => listener(code ?? -1)),
          onError: (listener) => void child.on('error', listener),
          kill: () => void child.kill('SIGKILL'),
        },
        declaredAccountIds: ['a'], forward: async () => Promise.reject(new Error('unused')), timeoutMs, maxOutputBytes: 1_000,
      });
      return { result, background: Number(readFileSync(note, 'utf8')) };
    }
    const finished = await relayed('exit 3', 60_000);
    expect(finished.result).toMatchObject({ outcome: 'exited', exitCode: 3, stdout: 'out\n' });
    await pause(4_500);
    expect(isAlive(finished.background)).toBe(true);
    process.kill(finished.background, 'SIGKILL');

    const cut = await relayed('sleep 300', 3_000);
    expect(cut.result.outcome).toBe('timeout');
    expect(await until(() => !isAlive(cut.background))).toBe(true);
  }, 40_000);
});
