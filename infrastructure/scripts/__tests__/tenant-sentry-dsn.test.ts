/**
 * IMX-3.11: tenants report to our Sentry without anyone setting it per tenant. The control plane
 * runs Compose with its own environment, and Compose takes that over the tenant's .env.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const INFRA = join(__dirname, '../..');
const OURS = 'https://ours@sentry.test/1';
const OTHER = 'https://other@sentry.test/2';
// Only what the commands need: a SENTRY_DSN of this machine stays out.
const baseEnv = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };

const dockerReady = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

// CI's runner always has Docker, so there a missing daemon fails instead of skipping.
describe.skipIf(!dockerReady && !process.env.CI)("a tenant's SENTRY_DSN", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'tenant-sentry-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** What web, realtime and the processor would be started with. */
  const started = (line: string, env: Record<string, string>): string[] => {
    const envFile = join(dir, '.env');
    const template = readFileSync(join(INFRA, 'env.tenant.template'), 'utf-8')
      .replace(/__[A-Z_]+__/g, 'x')
      .replace(/^SENTRY_DSN=.*\n/m, '');
    writeFileSync(envFile, `${template}\n${line}\n`);
    const result = spawnSync(
      'docker',
      ['compose', '-p', `ps-dsn-test-${process.pid}`, '-f', join(INFRA, 'docker-compose.tenant.yml'), '--env-file', envFile, 'config', '--format', 'json'],
      { env: { ...baseEnv, ...env }, encoding: 'utf-8' },
    );
    expect(result.stderr).toBe('');
    const { services } = JSON.parse(result.stdout) as { services: Record<string, { environment: Record<string, string> }> };
    return ['web', 'realtime', 'processor'].map((name) => services[name].environment.SENTRY_DSN);
  };

  it.each([
    ['no line for it', ''],
    ['a blank one', 'SENTRY_DSN='],
    ['a different one', `SENTRY_DSN=${OTHER}`],
  ])("given the control plane's own and a tenant .env with %s, should use the control plane's", (_given, line) => {
    expect(started(line, { SENTRY_DSN: OURS })).toEqual([OURS, OURS, OURS]);
  });

  it('given a stack run by hand with none in the environment, should use the one in .env', () => {
    expect(started(`SENTRY_DSN=${OURS}`, {})).toEqual([OURS, OURS, OURS]);
  });
});

describe('generate-tenant-env.sh', () => {
  const generated = (env: Record<string, string>): string | undefined =>
    spawnSync('bash', [join(INFRA, 'scripts/generate-tenant-env.sh'), 'acme'], { env: { ...baseEnv, ...env }, encoding: 'utf-8' })
      .stdout.split('\n')
      .find((line) => line.startsWith('SENTRY_DSN='));

  it("given the control plane's SENTRY_DSN, should write it to the tenant's .env, so the stack also starts by hand", () => {
    expect(generated({ SENTRY_DSN: OURS })).toBe(`SENTRY_DSN=${OURS}`);
  });

  it('given none, should leave the line blank to fill in', () => {
    expect(generated({})).toBe('SENTRY_DSN=');
  });
});
