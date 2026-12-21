/**
 * ADR 0012 T3/T13 — `summarizeRelayRun`: what the bash tool result says about
 * the requests a script made. Counts per account and outcome (never a body),
 * and every distinct request that is waiting for a person's approval, in the
 * exact shape `http_request` hands the approval card.
 */
import { describe, expect, it } from 'vitest';
import type { HttpRequestToolResult } from '../../to-http-request-tool-result';
import type { RequestDigest } from '../../grant';
import type { ApprovalSubject } from '../../canonical-request';
import { RELAY_MAX_APPROVALS_LISTED, summarizeRelayRun } from '../summarize-relay-run';
import type { RelayRequestRecord } from '../run-relay-session';

const subject = { origin: 'https://gmail.googleapis.com', path: '/gmail/v1/users/me/messages/send' } as unknown as ApprovalSubject;
const ok = (accountId: string): RelayRequestRecord => ({ accountId, method: 'GET', url: 'https://x/', result: { ok: true, accountId, status: 200, headers: {}, body: 'secret-ish body', bodyOmitted: null, truncated: false, redacted: false } });
const needsApproval = (accountId: string, digest: string): RelayRequestRecord => ({
  accountId,
  method: 'POST',
  url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
  result: {
    ok: false,
    accountId,
    error: 'approval_required',
    message: 'm',
    approval: { accountId, requestDigest: digest as RequestDigest, subject, stepUp: false },
  } satisfies HttpRequestToolResult,
});
const refused = (accountId: string | null, error: string): RelayRequestRecord => ({ accountId, method: null, url: null, result: { ok: false, accountId, error, message: 'm' } as HttpRequestToolResult });

describe('summarizeRelayRun', () => {
  it('given no requests, should say the script made none', () => {
    expect(summarizeRelayRun([])).toEqual({ requests: 0, byAccount: [], approvalsRequired: [] });
  });

  it('given mixed outcomes, should count per account and per outcome word, and carry no response body', () => {
    const actual = summarizeRelayRun([ok('a'), ok('a'), refused('a', 'out_of_scope'), ok('b'), refused(null, 'relay_bad_request')]);
    const expected = {
      requests: 5,
      byAccount: [
        { accountId: 'a', succeeded: 2, failed: { out_of_scope: 1 } },
        { accountId: 'b', succeeded: 1, failed: {} },
        { accountId: null, succeeded: 0, failed: { relay_bad_request: 1 } },
      ],
      approvalsRequired: [],
    };
    expect(actual).toEqual(expected);
    expect(JSON.stringify(actual)).not.toContain('secret-ish body');
  });

  it('given requests waiting for approval, should list each distinct digest once, as the approval card expects', () => {
    const actual = summarizeRelayRun([needsApproval('a', 'd1'), needsApproval('a', 'd1'), needsApproval('a', 'd2')]);
    expect(actual.approvalsRequired).toEqual([
      { accountId: 'a', requestDigest: 'd1', subject, stepUp: false },
      { accountId: 'a', requestDigest: 'd2', subject, stepUp: false },
    ]);
  });

  it('given two accounts sending the same request (same digest), should list one card per account', () => {
    const actual = summarizeRelayRun([needsApproval('a', 'd1'), needsApproval('b', 'd1'), needsApproval('b', 'd1')]);
    expect(actual.approvalsRequired).toEqual([
      { accountId: 'a', requestDigest: 'd1', subject, stepUp: false },
      { accountId: 'b', requestDigest: 'd1', subject, stepUp: false },
    ]);
  });

  it('given more pending approvals than the cap, should list only the first ones', () => {
    const records = Array.from({ length: RELAY_MAX_APPROVALS_LISTED + 3 }, (_, index) => needsApproval('a', `d${index}`));
    expect(summarizeRelayRun(records).approvalsRequired).toHaveLength(RELAY_MAX_APPROVALS_LISTED);
  });
});
