/**
 * ADR 0012 §Admission — `decideRelayAdmission`: whether a `bash` call that
 * names accounts may run under the relay at all. The relay exists exactly
 * where `http_request` does (deployment + this agent's allowlist), only in a
 * sandbox no second person can run code in, only on a substrate that serves a
 * server-opened duplex exec, and only for a small, well-formed declaration.
 */
import { describe, expect, it } from 'vitest';
import { decideRelayAdmission, RELAY_MAX_DECLARED_ACCOUNTS, type RelayAdmissionInput } from '../decide-relay-admission';

const base: RelayAdmissionInput = {
  actorUserId: 'u1',
  declaredAccountIds: ['acct_1'],
  accountsConfigured: true,
  enabledTools: null,
  substrateSupportsRelay: true,
  sandbox: { sessionOwnerUserId: 'u1', driveId: null, driveMemberUserIds: null },
};

describe('decideRelayAdmission', () => {
  it('given the actor’s own driveless session on a relay-capable substrate, should admit the declared accounts', () => {
    expect(decideRelayAdmission(base)).toEqual({ ok: true, accountIds: ['acct_1'] });
  });

  it('given a solo drive owned by the actor, should admit', () => {
    const actual = decideRelayAdmission({ ...base, sandbox: { sessionOwnerUserId: 'u1', driveId: 'd1', driveMemberUserIds: ['u1'] } });
    expect(actual).toEqual({ ok: true, accountIds: ['acct_1'] });
  });

  it('given duplicate account ids, should admit each once in the order given', () => {
    const actual = decideRelayAdmission({ ...base, declaredAccountIds: ['b', 'a', 'b'] });
    expect(actual).toEqual({ ok: true, accountIds: ['b', 'a'] });
  });

  it('given a deployment without the credential plane, should refuse as the http_request tool is absent there too', () => {
    expect(decideRelayAdmission({ ...base, accountsConfigured: false })).toEqual({ ok: false, reason: 'relay_accounts_unavailable' });
  });

  it('given an agent whose tool allowlist omits http_request, should refuse', () => {
    expect(decideRelayAdmission({ ...base, enabledTools: ['bash', 'read_page'] })).toEqual({ ok: false, reason: 'relay_accounts_unavailable' });
  });

  it('given an agent whose allowlist includes http_request, should admit', () => {
    expect(decideRelayAdmission({ ...base, enabledTools: ['bash', 'http_request'] })).toEqual({ ok: true, accountIds: ['acct_1'] });
  });

  it('given a drive with another member, should refuse: a second person can run code in that VM', () => {
    const actual = decideRelayAdmission({ ...base, sandbox: { sessionOwnerUserId: 'u1', driveId: 'd1', driveMemberUserIds: ['u1', 'u2'] } });
    expect(actual).toEqual({ ok: false, reason: 'relay_shared_sandbox' });
  });

  it('given a drive whose membership could not be read, should refuse rather than assume it is solo', () => {
    const actual = decideRelayAdmission({ ...base, sandbox: { sessionOwnerUserId: 'u1', driveId: 'd1', driveMemberUserIds: null } });
    expect(actual).toEqual({ ok: false, reason: 'relay_shared_sandbox' });
  });

  it('given a session owned by someone else, should refuse', () => {
    const actual = decideRelayAdmission({ ...base, sandbox: { sessionOwnerUserId: 'u2', driveId: null, driveMemberUserIds: null } });
    expect(actual).toEqual({ ok: false, reason: 'relay_shared_sandbox' });
  });

  it('given an unknown session owner, should refuse', () => {
    const actual = decideRelayAdmission({ ...base, sandbox: null });
    expect(actual).toEqual({ ok: false, reason: 'relay_shared_sandbox' });
  });

  it('given a substrate without a duplex exec (a local environment today), should refuse', () => {
    expect(decideRelayAdmission({ ...base, substrateSupportsRelay: false })).toEqual({ ok: false, reason: 'relay_unsupported_substrate' });
  });

  it('given no accounts or more than the cap, should refuse the declaration', () => {
    const tooMany = Array.from({ length: RELAY_MAX_DECLARED_ACCOUNTS + 1 }, (_, index) => `acct_${index}`);
    const actual = [decideRelayAdmission({ ...base, declaredAccountIds: [] }), decideRelayAdmission({ ...base, declaredAccountIds: tooMany })];
    expect(actual).toEqual([{ ok: false, reason: 'relay_bad_declaration' }, { ok: false, reason: 'relay_bad_declaration' }]);
  });
});
