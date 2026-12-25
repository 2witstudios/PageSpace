/** Starting the move of chats on production: only by a person, only as chosen, and with counts only in the log. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';

const MACHINE = 'fa1e0001234';
const RUN = 'po1u8yd5y1wrfpa5wnqfvnb8';
let dir: string;

const fake = (name: string, body: string) => {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'move-chats-'));
  writeFileSync(join(dir, 'log'), [
    `2026-12-25T10:00:00Z app[${MACHINE}] iad [info]  user seidnlm1wahjp5w5pz2ewvf3: 1 of 1 chat(s)`,
    `2026-12-25T10:00:00Z app[${MACHINE}] iad [info]MOVE-CHATS run ${RUN}`,
    `2026-12-25T10:00:00Z app[${MACHINE}] iad [info]MOVE-CHATS count chats 12`,
    `2026-12-25T10:00:00Z app[${MACHINE}] iad [info]DATABASE_URL=postgres://owner:secret@db`,
    `2026-12-25T10:00:00Z app[${MACHINE}] iad [info]MOVE-CHATS result finished`,
  ].join('\n'));
  writeFileSync(join(dir, 'machine.json'), JSON.stringify({
    state: 'stopped', events: [{ type: 'exit', timestamp: 1, request: { exit_event: { exited_at: '2026-10-15T18:40:30.498Z', exit_code: 0, signal: -1 } } }],
  }));
  fake('docker', 'exit 0');
  fake('sleep', 'exit 0');
  fake('timeout', 'shift; exec "$@"');
  fake('flyctl', `echo "$*" >> "${dir}/calls"; case "$1" in machine) echo "Machine ID: ${MACHINE}" ;; logs) cat "${dir}/log" ;; esac`);
  fake('curl', `prev=""; for arg in "$@"; do [ "$prev" = "-o" ] && cp "${dir}/machine.json" "$arg"; prev="$arg"; done; printf 200`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function start(env: Record<string, string>) {
  const { status, stdout, stderr } = spawnSync(resolve(__dirname, '../deploy/move-chats.sh'), ['sha-abc'], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FLY_API_TOKEN: 'x', DIAGNOSTICS_DIR: join(dir, 'diagnostics'), ...env }, encoding: 'utf8',
  });
  const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').split('\n') : [];
  return { status, output: stdout + stderr, command: calls.find((call) => call.startsWith('machine run'))?.split(' -- ')[1] };
}

describe('move-chats.sh', () => {
  const SCRIPT = 'bun scripts/move-global-conversations.ts';

  it.each([
    [{ ACTION: 'dry-run' }, '--dry-run --all'],
    [{ ACTION: 'dry-run', LIMIT: '5' }, '--dry-run --all --limit 5'],
    [{ ACTION: 'move', CONFIRM: 'move', LIMIT: '20' }, '--all --limit 20'],
    [{ ACTION: 'verify' }, '--verify'],
    [{ ACTION: 'revert', CONFIRM: 'revert', RUN_ID: RUN }, `--revert --run ${RUN}`],
  ])('given %j, should run the script with %s and nothing that names people', (env, options) => {
    const { status, command } = start(env);
    expect(command).toBe(`${SCRIPT} ${options} --counts-only`);
    expect(status).toBe(0);
  });

  it.each([
    [{}], [{ ACTION: 'all' }], [{ ACTION: 'move' }], [{ ACTION: 'move', CONFIRM: 'yes' }], [{ ACTION: 'revert', RUN_ID: RUN }],
    [{ ACTION: 'revert', CONFIRM: 'revert' }], [{ ACTION: 'revert', CONFIRM: 'revert', RUN_ID: 'x; rm -rf /' }],
    [{ ACTION: 'move', CONFIRM: 'move', RUN_ID: RUN }], [{ ACTION: 'dry-run', LIMIT: '0' }], [{ ACTION: 'dry-run', LIMIT: '1 --all' }], [{ ACTION: 'verify', LIMIT: '5' }],
  ])('given %j, should start nothing', (env) => {
    expect(start(env as Record<string, string>)).toMatchObject({ status: 2, command: undefined });
  });

  it('should print the run and its counts and nothing else of the machine\'s log', () => {
    const { output } = start({ ACTION: 'dry-run' });
    expect(output).toContain(`MOVE-CHATS run ${RUN}\nMOVE-CHATS count chats 12\nMOVE-CHATS result finished`);
    expect(output).not.toMatch(/seidnlm1|secret|DATABASE_URL/);
  });

  it('should fail when the script failed, and still print the counts', () => {
    writeFileSync(join(dir, 'machine.json'), readFileSync(join(dir, 'machine.json'), 'utf8').replace('"exit_code":0', '"exit_code":1'));
    const { status, output } = start({ ACTION: 'verify' });
    expect(status).toBe(1);
    expect(output).toContain('MOVE-CHATS count chats 12');
  });
});

describe('move-chats.yml', () => {
  const workflow = parse(readFileSync(resolve(__dirname, '../../.github/workflows/move-chats.yml'), 'utf8'));

  it('should start by hand only, read only unless chosen otherwise, from master, behind the production gate', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(workflow.on.workflow_dispatch.inputs.action).toMatchObject({ options: ['dry-run', 'move', 'verify', 'revert'], default: 'dry-run' });
    const job = workflow.jobs['move-chats'];
    expect(job).toMatchObject({ environment: 'fly-production', if: "github.ref == 'refs/heads/master'" });
    // What is typed reaches the shell as a variable, never as part of the script.
    for (const step of job.steps) expect(step.run ?? '').not.toContain('${{');
  });

  it('should take turns with a deploy', () => {
    const deploy = parse(readFileSync(resolve(__dirname, '../../.github/workflows/docker-images.yml'), 'utf8'));
    expect(workflow.concurrency).toEqual({ ...deploy.concurrency, group: deploy.concurrency.group.replace('${{ github.ref }}', 'refs/heads/master') });
  });
});
