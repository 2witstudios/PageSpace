export type AlertDetails = Record<string, string | undefined>;

/** Tells the people who run PageSpace about something only they can put right. Never throws. */
export type AlertOperators = (message: string, details: AlertDetails) => void;

export type OperatorAlertContext = {
  level: 'fatal';
  tags: { alert: 'operator' };
  extra: AlertDetails;
  fingerprint: string[];
};

/** Sentry adds the request being handled, and Stripe's holds the customer's email address. */
export function withoutRequest<E extends { request?: unknown; breadcrumbs?: unknown }>(event: E): E {
  return { ...event, request: undefined, breadcrumbs: undefined };
}

/**
 * The one definition of an operator alert, for every app that raises one: the Sentry rule that notifies
 * a person matches the tag `alert:operator`. `capture` hands it to the app's own Sentry SDK, and has to
 * run `withoutRequest` on the event.
 *
 * Pass identifiers only: no email address and no command output, which can hold both personal data
 * and secrets.
 */
export function createAlertOperators(
  capture: (message: string, context: OperatorAlertContext) => void
): AlertOperators {
  return (message, details) => {
    try {
      capture(message, {
        level: 'fatal',
        tags: { alert: 'operator' },
        extra: details,
        // One issue per payment, or a second customer's alert would be folded into the first's, even
        // for the same slug
        fingerprint: [message, details.stripeSubscriptionId ?? details.slug ?? 'unknown'],
      });
    } catch (error) {
      console.error(`Could not alert the operators: ${message}`, details, error);
    }
  };
}
