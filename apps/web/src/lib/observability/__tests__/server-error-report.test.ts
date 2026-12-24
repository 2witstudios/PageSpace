// @vitest-environment node
import { createRequire } from 'node:module';
import path from 'node:path';
import type * as SentryServer from '@sentry/nextjs';
import { describe, expect, it } from 'vitest';
import { getSentryOptions } from '@pagespace/lib/observability/sentry-env';

type Sdk = typeof SentryServer;
const require = createRequire(import.meta.url);
const EDGE = path.join(path.dirname(require.resolve('@sentry/nextjs/package.json')), 'build/cjs/edge/index.js');

type Envelope = Parameters<ReturnType<typeof SentryServer.makeFetchTransport>['send']>[0];
type Report = { breadcrumbs?: { category?: string; message?: string }[] };

/** The real SDK with our settings and a transport that only collects: what these tests read is what would be sent. */
async function reportAfterConsoleLine(Sentry: Sdk, options: ReturnType<typeof getSentryOptions>, consoleOn: boolean): Promise<Report> {
  const reports: Report[] = [];
  // The SDK does not start twice while a client is set.
  Sentry.getCurrentScope().setClient(undefined);
  Sentry.getIsolationScope().clear();
  Sentry.init({
    ...options,
    transport: () => ({
      send: async (envelope: Envelope) => {
        for (const [header, payload] of envelope[1]) if (header.type === 'event') reports.push(payload as Report);
        return {};
      },
      flush: async () => true,
    }),
  });
  expect(Sentry.getClient()?.getIntegrationByName('Console') !== undefined).toBe(consoleOn);
  console.info('a console line');
  Sentry.addBreadcrumb({ category: 'step', message: 'a step' });
  Sentry.captureException(new Error('boom'));
  await Sentry.flush(2000);
  await Sentry.close();
  expect(reports).toHaveLength(1);
  return reports[0];
}

const ENV = { nodeEnv: 'test', dsn: 'https://key@reports.example.com/1' };

describe.each([['server', '@sentry/nextjs'], ['edge', EDGE]])('an error report from the %s SDK', (_name, file) => {
  const Sentry: Sdk = require(file);

  it('should hold no console lines, and what else happened before', async () => {
    const report = await reportAfterConsoleLine(Sentry, getSentryOptions(ENV), false);
    expect(report.breadcrumbs?.map(({ category }) => category)).toEqual(['step']);
  });

  it('given the console integration is switched on again, should still hold no console lines', async () => {
    const report = await reportAfterConsoleLine(Sentry, getSentryOptions(ENV, [Sentry.consoleIntegration()]), true);
    expect(report.breadcrumbs?.map(({ category }) => category)).toEqual(['step']);
  });
});
