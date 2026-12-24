import * as Sentry from '@sentry/nextjs';
import { loggers } from '@pagespace/lib/logging/logger-config';
import type { AgentPurchaseReport } from '@pagespace/lib/billing/apple/apple-funding';

const MESSAGES: Record<AgentPurchaseReport, string> = {
  item_opened: 'App Store purchase by an AI agent account: see the admin Support page',
  item_failed: 'App Store purchase by an AI agent account, and its Support item could not be opened: look it up by transaction id',
};

/** Tell people Apple took a purchase from an AI agent account (lib billing/apple/apple-agent-purchase). */
export function alertAgentPurchase(report: AgentPurchaseReport, details: { userId?: string; transactionId: string | undefined }): void {
  loggers.api.error(MESSAGES[report], undefined, details);
  Sentry.captureMessage(MESSAGES[report], {
    level: 'error',
    fingerprint: ['app-store-agent-purchase', report],
    extra: details,
  });
}
