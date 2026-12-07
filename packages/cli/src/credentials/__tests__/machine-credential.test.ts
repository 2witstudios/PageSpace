import { describe, expect, it } from 'vitest';
import {
  credentialSecret,
  emptyCredentialsFile,
  getHost,
  machineProfileName,
  parseCredentialsFile,
  serializeCredentialsFile,
  upsertHost,
  type MachineHostCredential,
} from '../serialize.js';

const MACHINE: MachineHostCredential = {
  kind: 'machine',
  privateKey: 'MC4CAQAwBQYDK2VwBCIEIA',
  enrollmentId: 'enr_1',
  envId: 'env_1',
  serverPublicKey: 'MCowBQYDK2VwAyEA',
  serverKeyId: 'k1',
  scopes: [],
  createdAt: '2026-09-05T10:00:00.000Z',
};

describe('the machine credential — the private key lives ONLY in the credential store', () => {
  it('should round-trip through the credentials file under its env profile, alongside a login on the same host', () => {
    const host = 'https://pagespace.ai';
    let file = upsertHost(emptyCredentialsFile(), host, { kind: 'static', token: 'mcp_abc', scopes: ['account'], createdAt: MACHINE.createdAt });
    file = upsertHost(file, host, MACHINE, machineProfileName(MACHINE.enrollmentId));
    const reparsed = parseCredentialsFile(serializeCredentialsFile(file));
    expect(getHost(reparsed, host, 'env:enr_1')).toEqual(MACHINE);
    expect(getHost(reparsed, host)?.kind).toBe('static');
  });

  it('should treat the private key as the credential\'s secret (so listings prefix it and nothing prints it whole)', () => {
    expect(credentialSecret(MACHINE)).toBe(MACHINE.privateKey);
  });

  it('given a machine entry missing any identity field, should refuse the file as malformed rather than load a half-identity', () => {
    for (const field of ['privateKey', 'enrollmentId', 'envId', 'serverPublicKey', 'serverKeyId'] as const) {
      const broken = { ...MACHINE, [field]: '' };
      const raw = JSON.stringify({ version: 2, hosts: { 'https://pagespace.ai': { profiles: { 'env:enr_1': broken } } } });
      expect(() => parseCredentialsFile(raw), field).toThrow(/malformed/);
    }
  });

  it('should name the profile env:<enrollmentId>, disjoint from key names a user could pick', () => {
    expect(machineProfileName('enr_1')).toBe('env:enr_1');
  });
});

/**
 * LEN-2 / ADR 0010 — a machine credential carries nothing about the owner.
 * Until 2026-12 it also carried the owner's pinned passkeys, for a check the
 * machine no longer makes. A credential stored before then still carries the
 * field: it keeps loading, the field is ignored and never trusted for anything.
 */
describe('the owner approval data on a machine credential — written no more, still loadable', () => {
  const LEGACY_PINNED = { rpId: 'pagespace.test', origin: 'https://pagespace.test', credentials: [{ credentialId: 'cred-a', publicKeyCose: 'cose-a' }] };
  const roundTrip = (credential: unknown) => {
    const raw = JSON.stringify({ version: 2, hosts: { 'https://pagespace.ai': { profiles: { 'env:enr_1': credential } } } });
    return getHost(parseCredentialsFile(raw), 'https://pagespace.ai', 'env:enr_1') as MachineHostCredential | null;
  };

  it('a NEW credential carries no owner approval data at all', () => {
    expect('ownerApproval' in MACHINE).toBe(false);
    expect(JSON.stringify(MACHINE)).not.toContain('ownerApproval');
  });

  it('LEN-2: an EXISTING credential that still carries the old field keeps loading — identity intact, the field dropped, nothing stranded', () => {
    const loaded = roundTrip({ ...MACHINE, ownerApproval: LEGACY_PINNED });
    expect(loaded).toEqual(MACHINE);
    expect(loaded?.privateKey).toBe(MACHINE.privateKey);
    expect(loaded && 'ownerApproval' in loaded).toBe(false);
  });

  it.each<[string, unknown]>([
    ['a malformed pinning', { rpId: '', origin: 'x', credentials: 'nope' }],
    ['an empty pinning', { rpId: 'pagespace.test', origin: 'https://pagespace.test', credentials: [] }],
    ['a pinning with a null credential', { rpId: 'pagespace.test', origin: 'https://pagespace.test', credentials: [null] }],
    ['anything else in that field', 42],
  ])('LEN-2: the old field being %s no longer decides anything — the credential loads exactly the same', (_label, ownerApproval) => {
    expect(roundTrip({ ...MACHINE, ownerApproval })).toEqual(MACHINE);
  });

  it('re-saving a loaded credential writes no owner approval data back', () => {
    const loaded = roundTrip({ ...MACHINE, ownerApproval: LEGACY_PINNED });
    if (loaded === null) throw new Error('expected the legacy credential to load');
    const file = upsertHost(emptyCredentialsFile(), 'https://pagespace.ai', loaded, machineProfileName('enr_1'));
    expect(serializeCredentialsFile(file)).not.toContain('ownerApproval');
  });
});
