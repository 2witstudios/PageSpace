import { describe, it, expect } from 'vitest';
import { getSentryOptions, trimAddressesIntegration } from '../sentry-env';

describe('getSentryOptions', () => {
  it('sets tracesSampleRate to 1.0 in development', () => {
    const opts = getSentryOptions({ nodeEnv: 'development' });
    expect(opts.tracesSampleRate).toBe(1.0);
  });

  it('sets tracesSampleRate to 0.1 in production', () => {
    const opts = getSentryOptions({ nodeEnv: 'production' });
    expect(opts.tracesSampleRate).toBe(0.1);
  });

  it('sets tracesSampleRate to 0.1 when nodeEnv is undefined', () => {
    const opts = getSentryOptions({});
    expect(opts.tracesSampleRate).toBe(0.1);
  });

  it('passes dsn through unchanged', () => {
    const dsn = 'https://abc123@o0.ingest.sentry.io/0';
    const opts = getSentryOptions({ dsn });
    expect(opts.dsn).toBe(dsn);
  });

  it('passes undefined dsn through', () => {
    const opts = getSentryOptions({});
    expect(opts.dsn).toBeUndefined();
  });

  it('always sets enableLogs to true', () => {
    expect(getSentryOptions({ nodeEnv: 'development' }).enableLogs).toBe(true);
    expect(getSentryOptions({ nodeEnv: 'production' }).enableLogs).toBe(true);
  });

  it('defaults sendDefaultPii to false for privacy safety', () => {
    expect(getSentryOptions({}).sendDefaultPii).toBe(false);
    expect(getSentryOptions({ nodeEnv: 'development' }).sendDefaultPii).toBe(false);
    expect(getSentryOptions({ nodeEnv: 'production' }).sendDefaultPii).toBe(false);
  });

  it('enables sendDefaultPii when explicitly opted in', () => {
    expect(getSentryOptions({ sendDefaultPii: true }).sendDefaultPii).toBe(true);
  });
});

describe('trimAddressesIntegration', () => {
  it('is among the options every app starts Sentry with', () => {
    expect(getSentryOptions({}).integrations).toContain(trimAddressesIntegration);
  });

  it('shortens the addresses in every item just before it is sent', () => {
    let beforeEnvelope: (envelope: never) => void = () => {};
    trimAddressesIntegration.setup({ on: (_hook: string, callback: (envelope: never) => void) => { beforeEnvelope = callback; } });
    const envelope = [
      { dsn: 'https://key@reports.example.com/1', trace: { transaction: '/s/abc' } },
      [[{ type: 'event' }, { request: { url: 'https://example.com/a?x=1', data: 'what was sent', cookies: { a: 'b' } } }], [{ type: 'log' }, { items: [{ body: 'GET /invite/abc' }] }]],
    ];
    beforeEnvelope(envelope as never);
    expect(envelope).toEqual([
      { dsn: 'https://key@reports.example.com/1', trace: { transaction: '/s/[token]' } },
      [[{ type: 'event' }, { request: { url: 'https://example.com/a' } }], [{ type: 'log' }, { items: [{ body: 'GET /invite/[token]' }] }]],
    ]);
  });
});
