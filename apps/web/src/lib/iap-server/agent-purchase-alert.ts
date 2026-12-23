import * as Sentry from '@sentry/nextjs';
import { loggers } from '@pagespace/lib/logging/logger-config';

/**
 * Somebody was charged through the App Store on an AI agent account. The Support item opened with
 * the purchase is the record (lib billing/apple/apple-agent-purchase); this tells people to look.
 */
export function alertAgentPurchase(details: { userId?: string; transactionId: string | undefined }): void {
  loggers.api.error('App Store purchase by an AI agent account: see the admin Support page', undefined, details);
  Sentry.captureMessage('App Store purchase by an AI agent account: see the admin Support page', {
    level: 'error',
    fingerprint: ['app-store-agent-purchase'],
    extra: details,
  });
}
