/**
 * IMX-3.11: a tenant without TENANT_SENTRY_DSN cannot be started or upgraded, and everything else
 * (backups, ps, logs, down) still works. So Compose passes the value through, and the refusal is
 * in tenant-stack.sh, the control plane and the services themselves.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const INFRA = join(__dirname, '../..');
const COMPOSE = join(INFRA, 'docker-compose.tenant.yml');
const STACK = join(INFRA, 'scripts/tenant-stack.sh');
// Only what docker and the script need: a TENANT_SENTRY_DSN or SENTRY_DSN of this machine stays out.
const baseEnv = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };

let dir: string;
let envFile: string;

const writeEnv = (sentry: string): void => {
  const template = readFileSync(join(INFRA, 'env.tenant.template'), 'utf-8')
    .replace(/__[A-Z_]+__/g, 'x')
    .replace(/^TENANT_SENTRY_DSN=.*\n/m, '');
  writeFileSync(envFile, `${template}\n${sentry}\n`);
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tenant-sentry-'));
  envFile = join(dir, '.env');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const dockerReady = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

// CI's runner always has Docker, so there a missing daemon fails instead of skipping.
describe.skipIf(!dockerReady && !process.env.CI)('docker compose with TENANT_SENTRY_DSN unset', () => {
  // A project nobody has: the commands run for real and find nothing to act on.
  const compose = (args: string[], env: Record<string, string> = {}) =>
    spawnSync('docker', ['compose', '-p', `ps-dsn-test-${process.pid}`, '-f', COMPOSE, '--env-file', envFile, ...args], {
      env: { ...baseEnv, ...env },
      encoding: 'utf-8',
    });

  it.each([['ps'], ['logs'], ['down']])('should run %s', (command) => {
    writeEnv('');
    const result = compose([command]);
    expect(result.stderr).not.toMatch(/required variable|interpolat/);
    expect(result.status).toBe(0);
  });

  it('should get as far as the database container for a backup', () => {
    writeEnv('');
    const result = compose(['exec', '-T', 'postgres', 'pg_dump', '-U', 'pagespace', '-d', 'pagespace']);
    expect(result.stderr).toContain('service "postgres" is not running');
  });

  it("given only the control plane's SENTRY_DSN, should give the tenant an empty one, never that", () => {
    writeEnv('');
    const result = compose(['config'], { SENTRY_DSN: 'https://control-plane.test/1' });
    expect(result.status).toBe(0);
    expect(result.stdout.match(/^\s+SENTRY_DSN: .*$/gm)?.map((line) => line.trim())).toEqual(Array(3).fill('SENTRY_DSN: ""'));
  });
});

describe('tenant-stack.sh', () => {
  const run = (command: string, env: Record<string, string> = {}) => {
    const log = join(dir, 'docker.log');
    rmSync(log, { force: true });
    writeFileSync(join(dir, 'docker'), `#!/bin/sh\necho "$@" >> "${log}"\n`);
    chmodSync(join(dir, 'docker'), 0o755);
    const result = spawnSync('bash', [STACK, command, 'acme', '--env-file', envFile], {
      env: { ...baseEnv, PATH: `${dir}:${baseEnv.PATH}`, ...env },
      encoding: 'utf-8',
    });
    return { ...result, docker: existsSync(log) ? readFileSync(log, 'utf-8') : '' };
  };

  describe.each(['up', 'upgrade'])('%s', (command) => {
    it.each([
      ['no TENANT_SENTRY_DSN', ''],
      ['a blank one', 'TENANT_SENTRY_DSN='],
      ['a quoted blank one', 'TENANT_SENTRY_DSN=""'],
      ['only SENTRY_DSN', 'SENTRY_DSN=https://wrong.test/1'],
    ])('given %s, should fail by name before it calls docker', (_given, line) => {
      writeEnv(line);
      const result = run(command);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('TENANT_SENTRY_DSN');
      expect(result.docker).toBe('');
    });

    it.each([
      ['in the env file', 'TENANT_SENTRY_DSN=https://tenant.test/1', {}],
      ['in the environment, which Compose prefers', '', { TENANT_SENTRY_DSN: 'https://tenant.test/1' }],
    ])('given it %s, should go ahead', (_given, line, env) => {
      writeEnv(line);
      const result = run(command, env);
      expect(result.status).toBe(0);
      expect(result.docker).toContain('up -d');
    });
  });

  it.each(['down', 'status'])('given none, should still run %s', (command) => {
    writeEnv('');
    const result = run(command);
    expect(result.status).toBe(0);
    expect(result.docker).not.toBe('');
  });
});
