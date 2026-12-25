/** Starting the move of chats on production: only by a person, only as chosen, and with no number or person in the log. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';

const MACHINE = 'fa1e0001234';
const RUN = 'po1u8yd5y1wrfpa5wnqfvnb8';
const RELEASE = 'a'.repeat(40);
let dir: string;
const web = (...machines: object[]) => writeFileSync(join(dir, 'machines.json'), JSON.stringify(machines));

const fake = (name: string, body: string) => {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'move-chats-'));
  writeFileSync(join(dir, 'log'), [
    '  user seidnlm1wahjp5w5pz2ewvf3: 1 of 12 chat(s)', '  of every kind: 4711 chat(s) and 98765 message(s) before',
    'DATABASE_URL=postgres://owner:secret@db', `MOVE-CHATS move ${RUN}: done`,
  ].map((line) => `2026-12-25T10:00:00Z app[${MACHINE}] iad [info]${line}`).join('\n'));
  writeFileSync(join(dir, 'machine.json'), JSON.stringify({
    state: 'stopped', events: [{ type: 'exit', timestamp: 1, request: { exit_event: { exited_at: '2026-10-15T18:40:30.498Z', exit_code: 0, signal: -1 } } }],
  }));
  web(
    { id: 'w1', name: 'web', state: 'started', image_ref: { tag: `sha-${RELEASE}` } },
    { id: 'w2', name: 'old', state: 'stopped', image_ref: { tag: 'sha-old' } },
    { id: 'm1', name: 'migrations-1', state: 'started', image_ref: { tag: 'migrate-sha-x' } },
  );
  fake('docker', 'exit 0');
  fake('sleep', 'exit 0');
  fake('timeout', 'shift; exec "$@"');
  fake('flyctl', `echo "$*" >> "${dir}/calls"; case "$1" in machine) echo "Machine ID: ${MACHINE}" ;; logs) n=$(cat "${dir}/asked" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/asked"; [ "$n" -lt "\${LOG_ARRIVES_AT:-0}" ] || cat "${dir}/log" ;; esac`);
  fake('curl', `prev=""; for arg in "$@"; do [ "$prev" = "-o" ] && out="$arg"; prev="$arg"; done; case "$prev" in */machines) cat "${dir}/machines.json" ;; *) cp "${dir}/machine.json" "$out"; printf 200 ;; esac`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function start(env: Record<string, string>) {
  const { status, stdout, stderr } = spawnSync(resolve(__dirname, '../deploy/move-chats.sh'), [join(dir, 'name')], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FLY_API_TOKEN: 'x', DIAGNOSTICS_DIR: join(dir, 'diagnostics'), ...env }, encoding: 'utf8',
  });
  const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').split('\n') : [];
  return { status, output: stdout + stderr, command: calls.find((call) => call.startsWith('machine run'))?.split(' -- ')[1] };
}

describe('move-chats.sh', () => {
  const SCRIPT = 'bun scripts/move-global-conversations.ts';

  it.each([
    [{ ACTION: 'dry-run' }, '--dry-run --all --as-run <id>'],
    [{ ACTION: 'dry-run', LIMIT: '5' }, '--dry-run --all --as-run <id> --limit 5'],
    [{ ACTION: 'move', CONFIRM: 'move', LIMIT: '20' }, '--all --as-run <id> --limit 20'],
    [{ ACTION: 'verify' }, '--verify'],
    [{ ACTION: 'revert', CONFIRM: 'revert', RUN_ID: RUN }, `--revert --run ${RUN}`],
  ])('given %j, should run the script with %s once', (env, options) => {
    const { status, command } = start(env);
    expect(command?.replace(/--as-run r[0-9a-f]{24}/, '--as-run <id>')).toBe(`${SCRIPT} ${options}`);
    expect(status).toBe(0);
  });

  it.each([
    [{}], [{ ACTION: 'all' }], [{ ACTION: 'move' }], [{ ACTION: 'move', CONFIRM: 'yes' }], [{ ACTION: 'revert', RUN_ID: RUN }],
    [{ ACTION: 'revert', CONFIRM: 'revert' }], [{ ACTION: 'revert', CONFIRM: 'revert', RUN_ID: 'x; rm -rf /' }],
    [{ ACTION: 'move', CONFIRM: 'move', RUN_ID: RUN }], [{ ACTION: 'dry-run', LIMIT: '0' }], [{ ACTION: 'dry-run', LIMIT: '1 --all' }], [{ ACTION: 'verify', LIMIT: '5' }],
  ])('given %j, should start nothing', (env) => {
    expect(start(env as Record<string, string>)).toMatchObject({ status: 2, command: undefined });
  });

  it.each([['move', 'all'], ['revert', 'run']])('given %s, should show the id of the run before the machine starts', (action, flag) => {
    const { output, command } = start({ ACTION: action, CONFIRM: action, ...(action === 'revert' && { RUN_ID: RUN }), LOG_ARRIVES_AT: '99' });
    const id = command?.match(flag === 'run' ? /--run (\S+)/ : /--as-run (\S+)/)?.[1];
    expect(output).toContain(`Run: ${id} (${action})`);
    expect(output.indexOf(`Run: ${id}`)).toBeLessThan(output.indexOf('Migration machine:'));
  });

  it('should use the release web runs, and start nothing when that is not one known release', () => {
    expect(start({ ACTION: 'dry-run' }).output).toContain(`whose script is used: ${RELEASE}`);
    expect(readFileSync(join(dir, 'calls'), 'utf8')).toContain(`registry.fly.io/pagespace-web:migrate-sha-${RELEASE} `);
    const other = { state: 'started', image_ref: { tag: `sha-${'b'.repeat(40)}` } };
    for (const machines of [[], [{ state: 'started' }], [{ ...other, image_ref: { tag: 'latest' } }], [other, { ...other, image_ref: { tag: `sha-${RELEASE}` } }]]) {
      rmSync(join(dir, 'calls'), { force: true });
      web(...machines);
      expect(start({ ACTION: 'dry-run' })).toMatchObject({ status: 2, command: undefined });
    }
  });

  it('should run on staging when that is chosen, also while its web sleeps, and on no other app', () => {
    web({ state: 'stopped', image_ref: { tag: `sha-${RELEASE}` } });
    fake('curl', `echo "$*" >> "${dir}/asked-fly"; prev=""; for arg in "$@"; do [ "$prev" = "-o" ] && out="$arg"; prev="$arg"; done; case "$prev" in */machines) cat "${dir}/machines.json" ;; *) cp "${dir}/machine.json" "$out"; printf 200 ;; esac`);
    expect(start({ ACTION: 'dry-run', MOVE_APP: 'pagespace-web-staging' })).toMatchObject({ status: 0, output: expect.stringContaining('App: pagespace-web-staging\n') });
    for (const file of ['calls', 'asked-fly']) expect(readFileSync(join(dir, file), 'utf8')).not.toMatch(/pagespace-web(?!-staging)/);
    rmSync(join(dir, 'calls'));
    for (const MOVE_APP of ['pagespace-web', 'pagespace-db']) expect(start({ ACTION: 'dry-run', MOVE_APP })).toMatchObject({ status: 2, command: undefined });
  });

  const move = { ACTION: 'move', CONFIRM: 'move' };

  it('should print the run and how it ended, and nothing else of the machine\'s log', () => {
    const { output } = start(move);
    expect(output).toContain(`\nMOVE-CHATS move ${RUN}: done\n`);
    expect(output).not.toMatch(/4711|98765|chat\(s\)|seidnlm1|secret|DATABASE_URL/);
  });

  it('should ask again until the log has arrived', () => {
    const { status, output } = start({ ...move, LOG_ARRIVES_AT: '2' });
    expect(output).toContain(`MOVE-CHATS move ${RUN}: done`);
    expect(status).toBe(0);
  });

  it('should not take the start of a run for its end', () => {
    writeFileSync(join(dir, 'log'), `MOVE-CHATS move ${RUN}: started`);
    expect(start(move).output).toContain(`MOVE-CHATS move ${RUN}: started`);
    expect(readFileSync(join(dir, 'asked'), 'utf8').trim()).toBe('7');
  });

  it('should fail when the script failed, and still print the word', () => {
    writeFileSync(join(dir, 'machine.json'), readFileSync(join(dir, 'machine.json'), 'utf8').replace('"exit_code":0', '"exit_code":1'));
    writeFileSync(join(dir, 'log'), `MOVE-CHATS verify: found problems; runs ${RUN} ${RUN}`);
    const { status, output } = start({ ACTION: 'verify' });
    expect(status).toBe(1);
    expect(output).toContain(`MOVE-CHATS verify: found problems; runs ${RUN} ${RUN}`);
  });

  it('should stop the machine at the time limit, then read its log, remove it and fail, also when the log says nothing', () => {
    writeFileSync(join(dir, 'machine.json'), JSON.stringify({ state: 'started', events: [] }));
    const { status, output } = start({ ...move, MIGRATION_TIMEOUT_SECONDS: '30', LOG_ARRIVES_AT: '99' });
    expect(status).toBe(1);
    expect(output).toContain('timed out after 30s');
    expect(output).toContain(`No result in the log of machine ${MACHINE}`);
    const calls = readFileSync(join(dir, 'calls'), 'utf8');
    const at = [`machine stop ${MACHINE}`, `logs --instance ${MACHINE}`, `machine destroy ${MACHINE} --app pagespace-web --force`].map((call) => calls.indexOf(call));
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(at[0]).toBeGreaterThan(-1);
  });
});

describe('remove-move-machine.sh, after a cancelled run', () => {
  const remove = () => {
    const { status, stdout, stderr } = spawnSync(resolve(__dirname, '../deploy/remove-move-machine.sh'), [join(dir, 'name')], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FLY_API_TOKEN: 'x' }, encoding: 'utf8',
    });
    return { status, output: stdout + stderr };
  };

  it('should have the name before the machine starts, and remove that machine and no other', () => {
    fake('flyctl', `[ "$2" = run ] && cp "${dir}/name" "${dir}/at-start"; [ "$2" = destroy ] && echo "$3" >> "${dir}/destroyed" && echo '[]' > "${dir}/machines.json"; echo "Machine ID: ${MACHINE}"`);
    start({ ACTION: 'dry-run' });
    const name = readFileSync(join(dir, 'at-start'), 'utf8').trim();
    expect(name).toMatch(/^move-chats-\d+$/);
    rmSync(join(dir, 'destroyed'), { force: true });
    web({ id: 'w1', name: 'web', state: 'started' }, { id: 'mine', name, state: 'started' });
    expect(remove()).toMatchObject({ status: 0 });
    expect(readFileSync(join(dir, 'destroyed'), 'utf8')).toBe('mine\n');
  });

  it('should look twice for a machine it never saw, since Fly may still be making it', () => {
    writeFileSync(join(dir, 'name'), 'move-chats-1');
    web();
    // The machine appears while the script waits for its second look.
    fake('sleep', `[ -e "${dir}/slept" ] || { touch "${dir}/slept"; echo '[{"id":"late","name":"move-chats-1","state":"started"}]' > "${dir}/machines.json"; }`);
    fake('flyctl', `[ "$2" = destroy ] && echo "$3" >> "${dir}/destroyed" && echo '[]' > "${dir}/machines.json"`);
    expect(remove()).toMatchObject({ status: 0, output: expect.stringContaining('is gone') });
    expect(readFileSync(join(dir, 'destroyed'), 'utf8')).toBe('late\n');
  });

  it('should fail loudly when the machine stays or the list cannot be read, and pass when none was started', () => {
    expect(remove()).toMatchObject({ status: 0, output: 'No machine was started.\n' });
    writeFileSync(join(dir, 'name'), 'move-chats-1');
    web({ id: 'mine', name: 'move-chats-1', state: 'started' });
    expect(remove()).toMatchObject({ status: 1, output: expect.stringContaining('may still be moving chats') });
    writeFileSync(join(dir, 'machines.json'), '{"error":"unauthorized"}');
    expect(remove().status).toBe(1);
    web({ id: 'mine', name: 'move-chats-1', state: 'destroyed' });
    expect(remove().status).toBe(0);
  });
});

describe('move-chats.yml', () => {
  const workflow = parse(readFileSync(resolve(__dirname, '../../.github/workflows/move-chats.yml'), 'utf8'));

  it('should start by hand only, read only unless chosen otherwise, from master, behind the gate of its target', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(workflow.on.workflow_dispatch.inputs.action).toMatchObject({ options: ['dry-run', 'move', 'verify', 'revert'], default: 'dry-run' });
    expect(workflow.on.workflow_dispatch.inputs.target).toMatchObject({ options: ['production', 'staging'], default: 'production' });
    const job = workflow.jobs['move-chats'];
    expect(job).toMatchObject({
      environment: "${{ inputs.target == 'staging' && 'fly-staging' || 'fly-production' }}",
      env: { MOVE_APP: "${{ inputs.target == 'staging' && 'pagespace-web-staging' || 'pagespace-web' }}" }, if: "github.ref == 'refs/heads/master'",
    });
    // What is typed reaches the shell as a variable, never as part of the script.
    for (const step of job.steps) expect(step.run ?? '').not.toContain('${{');
  });

  it('should remove the machine however the job ends', () => {
    expect(workflow.jobs['move-chats'].steps.at(-1)).toMatchObject({ if: 'always()', run: expect.stringContaining('remove-move-machine.sh') });
  });

  it('should take turns with a deploy', () => {
    const deploy = parse(readFileSync(resolve(__dirname, '../../.github/workflows/docker-images.yml'), 'utf8'));
    expect(workflow.concurrency).toEqual({ ...deploy.concurrency, group: deploy.concurrency.group.replace('${{ github.ref }}', 'refs/heads/master') });
  });
});
