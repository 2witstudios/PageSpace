import * as Sentry from '@sentry/node'
import { createAlertOperators, withoutRequest } from '@pagespace/lib/observability/operator-alert'

export const alertOperators = createAlertOperators((message, context) => {
  Sentry.withScope((scope) => {
    scope.addEventProcessor(withoutRequest)
    Sentry.captureMessage(message, context)
  })
})

export type { AlertOperators, AlertDetails } from '@pagespace/lib/observability/operator-alert'
