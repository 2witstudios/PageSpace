import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Runs the real script with a fake docker that refuses the first N pushes, and a fake
// sleep that records the pauses instead of taking them.

const ROOT = resolve(__dirname, '../..');
const SCRIPT = join(ROOT, 'scripts/deploy/push-image.sh');
const IMAGE = 'registry.fly.io/pagespace-web:sha-abc1234';

let binDir: string;
let callsPath: string;

function writeFakeExecutable(name: string, body: string) {
  const path = join(binDir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeEach(() => {
  binDir = mkdtempSync(join(tmpdir(), 'push-image-fakebin-'));
  callsPath = join(binDir, 'calls.txt');
  writeFileSync(callsPath, '');
  writeFakeExecutable('sleep', `echo "sleep $*" >> "${callsPath}"`);
});

afterEach(() => {
  rmSync(binDir, { recursive: true, force: true });
});

function push(refusals: number) {
  writeFakeExecutable(
    'docker',
    `echo "docker $*" >> "${callsPath}"
try=$(grep -c '^docker' "${callsPath}")
[ "$try" -gt ${refusals} ] && exit 0
echo "refused upload $try: tls: access denied" >&2
exit 7`
  );
  const result = spawnSync(SCRIPT, [IMAGE], {
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
    encoding: 'utf-8',
  });
  return { ...result, calls: readFileSync(callsPath, 'utf-8').trim().split('\n') };
}

describe('push-image.sh', () => {
  it('given the push works at once, should push once and not pause', () => {
    const { status, calls } = push(0);

    expect({ status, calls }).toEqual({ status: 0, calls: [`docker push ${IMAGE}`] });
  });

  it('given two refused pushes, should succeed on the third and show both errors', () => {
    const { status, calls, stderr } = push(2);

    expect({ status, calls }).toEqual({
      status: 0,
      calls: [`docker push ${IMAGE}`, 'sleep 5', `docker push ${IMAGE}`, 'sleep 15', `docker push ${IMAGE}`],
    });
    expect(stderr).toContain('refused upload 1: tls: access denied');
    expect(stderr).toContain('refused upload 2: tls: access denied');
  });

  it("given every push is refused, should stop after four tries with docker's own error and exit code", () => {
    const { status, calls, stderr } = push(99);

    expect(status).toBe(7);
    expect(calls.filter((call) => call.startsWith('docker'))).toHaveLength(4);
    expect(calls.filter((call) => call.startsWith('sleep'))).toEqual(['sleep 5', 'sleep 15', 'sleep 30']);
    expect(stderr).toContain('refused upload 4: tls: access denied');
    expect(stderr).toContain('failed on try 4 of 4 (exit 7)');
  });

  it('given the deploy scripts and workflows, should be the only place that pushes with docker', () => {
    const files = ['scripts/deploy', '.github/workflows'].flatMap((dir) =>
      readdirSync(join(ROOT, dir)).filter((name) => /\.(sh|ya?ml)$/.test(name)).map((name) => `${dir}/${name}`)
    );
    const pushing = files.filter((file) => /^\s*(run:\s*)?docker push\b/m.test(readFileSync(join(ROOT, file), 'utf-8')));

    expect(pushing).toEqual(['scripts/deploy/push-image.sh']);
  });
});
