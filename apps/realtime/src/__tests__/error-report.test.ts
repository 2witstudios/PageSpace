import * as Sentry from '@sentry/node';
import { describe, expect, it } from 'vitest';
import { getSentryOptions } from '@pagespace/lib/observability/sentry-env';

type Sdk = typeof Sentry;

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
      send: async (envelope) => {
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

describe('an error report from the Node SDK', () => {
  it('should hold no console lines, and what else happened before', async () => {
    const report = await reportAfterConsoleLine(Sentry, getSentryOptions(ENV), false);
    expect(report.breadcrumbs?.map(({ category }) => category)).toEqual(['step']);
  });

  it('given the console integration is switched on again, should still hold no console lines', async () => {
    const report = await reportAfterConsoleLine(Sentry, getSentryOptions(ENV, [Sentry.consoleIntegration()]), true);
    expect(report.breadcrumbs?.map(({ category }) => category)).toEqual(['step']);
  });
});
