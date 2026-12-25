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
import { lateReplay } from "@/lib/observability/late-replay";

// Error reports need no consent. Session replay does, so it is not among the integrations here:
// the gate adds it once the person allows analytics.
const replay = createReplayGate({
  allowed: mayRecordReplay,
  // Its code is large, so it is fetched only when the gate asks.
  create: () => lateReplay(async () => {
    const { replayIntegration } = await import('@/lib/observability/replay-integration');
    return () => {
      const integration = replayIntegration(REPLAY_PRIVACY);
      Sentry.addIntegration(integration);
      return integration;
    };
  }),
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
