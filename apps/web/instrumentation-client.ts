import * as Sentry from "@sentry/nextjs";
import { getSentryOptions } from "@pagespace/lib/observability/sentry-env";
import {
  createReplayGate,
  followConsent,
  mayRecordReplay,
  REPLAY_PRIVACY,
  REPLAY_SAMPLE_RATES,
  withReplayGate,
} from "@/lib/observability/client-replay";

// The router drops a navigation on its way at any popstate it hears, and a browser calls window's
// popstate listeners in the order they were added; this file runs before the router starts. While
// Imago's phone sidebar is open it sets this function, to close on Back and lose nothing.
// Otherwise the function is not there and the listener does nothing.
window.addEventListener('popstate', (event) => window.imagoBeforePop?.(event));

// Error reports need no consent. Session replay does, so it is not among the integrations here:
// the gate adds it once the person allows analytics.
const replay = createReplayGate({
  allowed: mayRecordReplay,
  create: () => {
    const integration = Sentry.replayIntegration(REPLAY_PRIVACY);
    Sentry.addIntegration(integration);
    return integration;
  },
});

Sentry.init({
  ...getSentryOptions({
    nodeEnv: process.env.NODE_ENV,
    dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
    sendDefaultPii: process.env.NEXT_PUBLIC_SENTRY_SEND_DEFAULT_PII === 'true',
  }, [Sentry.breadcrumbsIntegration({ console: false })]),
  ...REPLAY_SAMPLE_RATES,
  transport: withReplayGate(Sentry.makeFetchTransport, replay.send),
});

followConsent(replay);

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
