// @vitest-environment node
/**
 * Every /api/cron route is in docker/cron/crontab, called with a method it answers, or is listed here with why not.
 * A route nobody calls looks finished and does nothing: due-date triggers were saved for months and never ran.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';

const CRON_ROUTES = resolve(__dirname, '..');
const DOCKER_CRON = resolve(__dirname, '../../../../../../../docker/cron');

/** Routes the crontab leaves out on purpose. Remove a route from here when it is scheduled. */
const NOT_SCHEDULED: Record<string, string> = {
  'reclaim-app-hosting-stripe': 'Never scheduled so far. It cancels Stripe subscriptions, so switching it on is a decision of its own.',
  'reconcile-ai-cost': 'Never scheduled so far. It corrects credit balances, so switching it on is a decision of its own.',
};

const routes = readdirSync(CRON_ROUTES, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name !== '__tests__').map(({ name }) => name).sort();
const scheduled = readFileSync(join(DOCKER_CRON, 'crontab'), 'utf8').split('\n')
  .filter((line) => !line.startsWith('#'))
  .flatMap((line) => {
    const call = /cron-curl (\S+) __WEB_URL__\/api\/cron\/([\w-]+)/.exec(line);
    return call ? [{ method: call[1], name: call[2], line }] : [];
  });

describe('docker/cron/crontab', () => {
  it('calls every /api/cron route that is not listed with a reason', () => {
    const called = new Set(scheduled.map(({ name }) => name));
    expect(routes.length).toBeGreaterThan(0);
    expect(routes.filter((name) => !called.has(name))).toEqual(Object.keys(NOT_SCHEDULED).sort());
  });

  it.each(scheduled)('$method $name is a route that answers that method', ({ method, name }) => {
    expect(routes).toContain(name);
    expect(readFileSync(join(CRON_ROUTES, name, 'route.ts'), 'utf8')).toMatch(new RegExp(`export (async function|const) ${method}\\b`));
  });

  it('starts due task triggers every minute, one tick at a time', () => {
    expect(scheduled.find(({ name }) => name === 'task-triggers')?.line).toMatch(/^\* \* \* \* \* flock -n /);
  });
});

describe('cron-curl', () => {
  const SECRET = 'test-secret';
  const dir = mkdtempSync(join(tmpdir(), 'cron-curl-'));
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  // The script is written for Alpine's sed; macOS's does not read its pattern.
  const readsPattern = execFileSync('sed', ['-e', 's|^https\\?:||'], { input: 'http:x', encoding: 'utf8' }).trim() === 'x';

  it.skipIf(!readsPattern)('signs a POST that the route accepts', () => {
    vi.stubEnv('CRON_SECRET', SECRET);
    const script = /<<'SCRIPT'\n([^]*?)\nSCRIPT\n/.exec(readFileSync(join(DOCKER_CRON, 'entrypoint.sh'), 'utf8'))?.[1];
    writeFileSync(join(dir, 'cron-curl'), (script ?? '').replaceAll('__CRON_SECRET__', SECRET));
    // Stands in for curl: prints what it was asked to send.
    writeFileSync(join(dir, 'curl'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    const url = 'http://web:3000/api/cron/task-triggers';

    const sent = execFileSync('sh', [join(dir, 'cron-curl'), 'POST', url], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' }).trim().split('\n');

    const method = sent[sent.indexOf('-X') + 1];
    const headers = sent.flatMap((arg, at) => (arg === '-H' ? [sent[at + 1].split(': ') as [string, string]] : []));
    expect([method, sent.at(-1)]).toEqual(['POST', url]);
    expect(validateSignedCronRequest(new Request(url, { method, headers }))).toBeNull();
    expect(validateSignedCronRequest(new Request(url, { method: 'GET', headers }))?.status).toBe(403);
  });
});
