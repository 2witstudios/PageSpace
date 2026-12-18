/**
 * ADR 0012 T2/T9/T11 — `decideRelayRequest`: what the server does with one
 * request a script sent. The body is hostile bytes: it must parse to exactly
 * the `http_request` input shape, name an account the call declared, and fit
 * the run's budget — otherwise the authority is never asked.
 */
import { describe, expect, it } from 'vitest';
import { decideRelayRequest, RELAY_MAX_REQUESTS_PER_RUN } from '../decide-relay-request';

const declared = ['acct_gmail', 'acct_stripe'];
const body = (value: unknown) => JSON.stringify(value);

describe('decideRelayRequest', () => {
  it('given a well-formed request for a declared account within budget, should forward exactly that request', () => {
    const actual = decideRelayRequest({
      body: body({ accountId: 'acct_gmail', method: 'GET', url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages', headers: { accept: 'application/json' } }),
      declaredAccountIds: declared,
      requestsSoFar: 0,
    });
    const expected = {
      ok: true,
      request: { accountId: 'acct_gmail', method: 'GET', url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages', headers: { accept: 'application/json' }, body: '' },
    };
    expect(actual).toEqual(expected);
  });

  it('given an account the call did not declare, should refuse it before the authority is asked', () => {
    const actual = decideRelayRequest({ body: body({ accountId: 'acct_other', method: 'GET', url: 'https://x.example/' }), declaredAccountIds: declared, requestsSoFar: 0 });
    expect(actual).toEqual({ ok: false, accountId: 'acct_other', reason: 'relay_account_not_declared' });
  });

  it('given a body that is not the http_request shape, should refuse it as a bad request', () => {
    const bodies = [
      'not json',
      body([]),
      body({ accountId: 'acct_gmail', method: 'CONNECT', url: 'https://x.example/' }),
      body({ accountId: 'acct_gmail', method: 'GET' }),
      body({ accountId: 'acct_gmail', method: 'GET', url: 'https://x.example/', headers: { a: 1 } }),
      body({ accountId: 'acct_gmail', method: 'GET', url: 'https://x.example/', extra: true }),
    ];
    const actual = bodies.map((value) => decideRelayRequest({ body: value, declaredAccountIds: declared, requestsSoFar: 0 }));
    const expected = bodies.map(() => ({ ok: false, accountId: null, reason: 'relay_bad_request' }));
    expect(actual).toEqual(expected);
  });

  it('given a body over the http_request body limit, should refuse it as a bad request', () => {
    const actual = decideRelayRequest({
      body: body({ accountId: 'acct_gmail', method: 'POST', url: 'https://x.example/', body: 'x'.repeat(1_000_001) }),
      declaredAccountIds: declared,
      requestsSoFar: 0,
    });
    expect(actual).toEqual({ ok: false, accountId: null, reason: 'relay_bad_request' });
  });

  it('given the run has already relayed its cap of requests, should refuse every further request', () => {
    const actual = decideRelayRequest({ body: body({ accountId: 'acct_gmail', method: 'GET', url: 'https://x.example/' }), declaredAccountIds: declared, requestsSoFar: RELAY_MAX_REQUESTS_PER_RUN });
    expect(actual).toEqual({ ok: false, accountId: 'acct_gmail', reason: 'relay_limit_reached' });
  });
});
