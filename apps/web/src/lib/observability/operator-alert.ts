import * as Sentry from '@sentry/nextjs';
import { createAlertOperators, withoutRequest } from '@pagespace/lib/observability/operator-alert';

export const alertOperators = createAlertOperators((message, context) => {
  Sentry.withScope((scope) => {
    scope.addEventProcessor(withoutRequest);
    Sentry.captureMessage(message, context);
  });
});
