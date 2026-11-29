import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Runs the REAL smoke test with a fake curl (and no-op sleep) on PATH, so each case proves
// whether a given /api/health response lets the pipeline promote the release to prod.

const SCRIPT = resolve(__dirname, '../deploy/smoke-test.sh');

let binDir: string;

function respondWith(httpCode: string, body: unknown) {
  writeFileSync(join(binDir, 'body.json'), JSON.stringify(body));
  const curl = join(binDir, 'curl');
  writeFileSync(
    curl,
    `#!/bin/sh
outfile=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then outfile="$arg"; fi
  prev="$arg"
done
cp "${binDir}/body.json" "$outfile"
printf '%s' '${httpCode}'
`
  );
  chmodSync(curl, 0o755);
}

function run() {
  return spawnSync(SCRIPT, ['https://staging.example', '2', '0'], {
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
    encoding: 'utf-8',
  });
}

beforeEach(() => {
  binDir = mkdtempSync(join(tmpdir(), 'smoke-test-fakebin-'));
  const sleep = join(binDir, 'sleep');
  writeFileSync(sleep, '#!/bin/sh\nexit 0\n');
  chmodSync(sleep, 0o755);
});

afterEach(() => {
  rmSync(binDir, { recursive: true, force: true });
});

describe('smoke-test.sh', () => {
  it('given a healthy, DB-connected instance, should pass', () => {
    respondWith('200', { status: 'healthy', checks: { database: 'connected', monitoring: 'active' } });

    expect(run().status).toBe(0);
  });

  it('given a DB-connected instance degraded ONLY by monitoring misconfiguration, should pass with a warning', () => {
    respondWith('200', { status: 'degraded', checks: { database: 'connected', monitoring: 'misconfigured' }, warnings: ['x'] });

    const result = run();

    expect({ status: result.status, warned: result.stdout.includes('::warning::') }).toEqual({ status: 0, warned: true });
  });

  it.each([
    ['the database is disconnected (debounced 200)', '200', { status: 'degraded', checks: { database: 'disconnected', monitoring: 'active' }, error: 'Database connectivity check failed' }],
    ['the handler failed unexpectedly', '200', { status: 'degraded', checks: { database: 'connected', monitoring: 'misconfigured' }, error: 'Health check failed unexpectedly' }],
    ['a sustained DB outage returns 503', '503', { status: 'degraded', checks: { database: 'disconnected', monitoring: 'active' } }],
    ['the instance is unreachable', '000', {}],
  ])('given %s, should fail after its retries', (_label, httpCode, body) => {
    respondWith(httpCode, body);

    const result = run();

    expect({ status: result.status, failed: result.stderr.includes('Smoke test FAILED after 2 attempts') }).toEqual({ status: 1, failed: true });
  });
});
