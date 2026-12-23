import * as Sentry from '@sentry/node'

export type AlertDetails = Record<string, string | undefined>

/** Tells the people who run PageSpace about something only they can put right. Never throws. */
export type AlertOperators = (message: string, details: AlertDetails) => void

/**
 * Sentry, because it is the control plane's only channel to a person. Pass identifiers only: no email
 * address and no command output, which can hold both personal data and secrets.
 */
export const alertOperators: AlertOperators = (message, details) => {
  try {
    Sentry.withScope((scope) => {
      // Sentry adds the request being handled, and Stripe's holds the customer's email address
      scope.addEventProcessor(({ request: _request, breadcrumbs: _breadcrumbs, ...event }) => event)
      Sentry.captureMessage(message, {
        level: 'fatal',
        tags: { alert: 'operator' },
        extra: details,
        // One issue per payment, or a second customer's alert would be folded into the first's, even for
        // the same slug
        fingerprint: [message, details.stripeSubscriptionId ?? details.slug ?? 'unknown'],
      })
    })
  } catch (error) {
    console.error(`Could not alert the operators: ${message}`, details, error)
  }
}
