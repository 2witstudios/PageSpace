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

interface Breadcrumb {
  category?: string;
  message?: string;
  data?: Record<string, unknown>;
}

/** The element of a click or a key press. Sentry hands over the event, or the element itself. */
function kindOfElement(hint: object | undefined): string | undefined {
  const event: unknown = hint !== undefined && 'event' in hint ? hint.event : undefined;
  if (typeof event !== 'object' || event === null) return undefined;
  const element: unknown = 'target' in event && event.target ? event.target : event;
  if (typeof element !== 'object' || element === null || !('tagName' in element)) return undefined;
  return typeof element.tagName === 'string' ? element.tagName.toLowerCase() : undefined;
}

/** What happened before an error: no console lines, and of an element only its kind. */
export function shortenBreadcrumb<T extends Breadcrumb>(breadcrumb: T, hint?: object): T | null {
  if (breadcrumb.category === 'console') return null;
  if (!breadcrumb.category?.startsWith('ui.')) return breadcrumb;
  return { ...breadcrumb, message: kindOfElement(hint), data: undefined };
}

interface Integration {
  name: string;
}

/** `extra`: integrations of the caller's own SDK. One with the name of a default replaces it. */
export function getSentryOptions(env: SentryEnv, extra: readonly Integration[] = []) {
  const isDev = env.nodeEnv === 'development';
  return {
    dsn: env.dsn,
    tracesSampleRate: isDev ? 1.0 : 0.1,
    enableLogs: true as const,
    sendDefaultPii: env.sendDefaultPii ?? false,
    // Each SDK's own integrations stay, except the one that copies console lines.
    integrations: <I extends Integration>(defaults: I[]): Integration[] => [
      ...defaults.filter(({ name }) => name !== 'Console'),
      ...extra,
      trimAddressesIntegration,
    ],
    beforeBreadcrumb: shortenBreadcrumb,
  };
}
