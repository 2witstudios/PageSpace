import { trimReport } from './trim-addresses';

export interface SentryEnv {
  nodeEnv?: string;
  dsn?: string;
  // Opt in via SENTRY_SEND_DEFAULT_PII=true; defaults false to avoid sending IPs/cookies (GDPR/CCPA).
  sendDefaultPii?: boolean;
}

/** What someone sent with a request, or is signed in with, is no part of a report about it. */
function withoutBody(payload: unknown): unknown {
  if (typeof payload !== 'object' || payload === null || !('request' in payload)) return payload;
  const { request } = payload;
  if (typeof request !== 'object' || request === null) return payload;
  return { ...payload, request: { ...request, data: undefined, cookies: undefined } };
}

type Envelope = [headers: { trace?: unknown }, items: [header: unknown, payload: unknown][]];

/**
 * Shortens the addresses in everything Sentry sends: errors, timings, spans, breadcrumbs and logs.
 * Session recordings do not pass here; the browser's replay gate trims those.
 */
export const trimAddressesIntegration = {
  name: 'TrimAddresses',
  // `object`: each app brings its own SDK's client type, and this package depends on none of them.
  setup(client: object): void {
    (client as { on(hook: 'beforeEnvelope', callback: (envelope: Envelope) => void): unknown }).on('beforeEnvelope', (envelope) => {
      const [headers, items] = envelope;
      if (headers.trace !== undefined) headers.trace = trimReport(headers.trace);
      for (const item of items) item[1] = trimReport(withoutBody(item[1]));
    });
  },
};

export function getSentryOptions(env: SentryEnv) {
  const isDev = env.nodeEnv === 'development';
  return {
    dsn: env.dsn,
    tracesSampleRate: isDev ? 1.0 : 0.1,
    enableLogs: true as const,
    sendDefaultPii: env.sendDefaultPii ?? false,
    // Added to each SDK's own integrations, not instead of them.
    integrations: [trimAddressesIntegration],
  };
}
