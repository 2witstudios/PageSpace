/**
 * `summarizeRelayRun` — what a relayed `bash` result reports about the
 * requests its script made (ADR 0012 T3, T13). Pure.
 *
 * Counts per account and per outcome word, never a response body: the script
 * already decided what to print. Every distinct request still waiting for a
 * person's approval is listed in the exact shape `http_request` returns, so the
 * chat renders the same approval card; once approved, re-running the script
 * sends that exact request once.
 */
import type { RelayRequestRecord } from './run-relay-session';

export const RELAY_MAX_APPROVALS_LISTED = 10;

type Approval = { readonly accountId: string; readonly requestDigest: string; readonly subject: unknown; readonly stepUp: boolean };

export type RelayRunSummary = {
  readonly requests: number;
  readonly byAccount: readonly { readonly accountId: string | null; readonly succeeded: number; readonly failed: Readonly<Record<string, number>> }[];
  readonly approvalsRequired: readonly Approval[];
};

export function summarizeRelayRun(records: readonly RelayRequestRecord[]): RelayRunSummary {
  const byAccount = new Map<string | null, { succeeded: number; failed: Record<string, number> }>();
  const approvals = new Map<string, Approval>();
  for (const { accountId, result } of records) {
    const entry = byAccount.get(accountId) ?? { succeeded: 0, failed: {} };
    byAccount.set(accountId, entry);
    if (result.ok) {
      entry.succeeded += 1;
      continue;
    }
    entry.failed[result.error] = (entry.failed[result.error] ?? 0) + 1;
    if ('approval' in result && result.approval !== undefined && !approvals.has(result.approval.requestDigest) && approvals.size < RELAY_MAX_APPROVALS_LISTED) {
      approvals.set(result.approval.requestDigest, result.approval);
    }
  }
  return {
    requests: records.length,
    byAccount: [...byAccount].map(([accountId, counts]) => ({ accountId, ...counts })),
    approvalsRequired: [...approvals.values()],
  };
}
