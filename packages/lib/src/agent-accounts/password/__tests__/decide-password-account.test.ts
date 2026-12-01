import { describe, it } from 'vitest';
import { assert } from './riteway';
import { decidePasswordAccount, type PasswordAccountInput } from '../decide-password-account';

const SEED = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const base: PasswordAccountInput = {
  name: ' Shop login ',
  allowedOrigins: ['https://Shop.Example.com', 'https://login.example.com:443', 'https://shop.example.com/'],
  username: ' agent@example.com ',
  password: ' s3cret pass ',
  totp: null,
  ownership: 'dedicated',
  acknowledged: false,
};
const decide = (overrides: Partial<PasswordAccountInput> = {}) => decidePasswordAccount({ input: { ...base, ...overrides } });

describe('decidePasswordAccount', () => {
  it('given sites, a username and a password, should pin each canonical origin once and keep the password exactly as typed', () => {
    assert({
      given: 'three spellings of two origins and a password with spaces',
      should: 'pin two sorted canonical origins, record the trimmed username on the row, keep the password verbatim off the row, and ask for every login',
      actual: decide(),
      expected: {
        ok: true,
        draft: { kind: 'password', name: 'Shop login', allowedOrigins: ['https://login.example.com:443', 'https://shop.example.com:443'], acknowledgment: 'dedicated_agent_account', approvalPolicy: null, loginName: 'agent@example.com' },
        material: { username: 'agent@example.com', password: ' s3cret pass ', totpSecret: null },
      },
    });
  });

  it('given a TOTP seed or otpauth URI, should store the canonical otpauth form', () => {
    const fromSeed = decide({ totp: SEED.toLowerCase() });
    const fromUri = decide({ totp: `otpauth://totp/Shop:agent?secret=${SEED}&digits=8` });
    assert({
      given: 'a lower-case seed, then a URI with 8 digits',
      should: 'normalize both to the stored otpauth form',
      actual: [fromSeed.ok && fromSeed.material.totpSecret, fromUri.ok && fromUri.material.totpSecret],
      expected: [`otpauth://totp/PageSpace?secret=${SEED}&algorithm=SHA1&digits=6&period=30`, `otpauth://totp/PageSpace?secret=${SEED}&algorithm=SHA1&digits=8&period=30`],
    });
  });

  it('given a personal login, should require the explicit tick and record which acknowledgment was given', () => {
    const ticked = decide({ ownership: 'personal', acknowledged: true });
    assert({
      given: 'personal without, then with, the tick',
      should: 'refuse, then record personal_login_acknowledged',
      actual: [decide({ ownership: 'personal' }).ok, ticked.ok && ticked.draft.acknowledgment],
      expected: [false, 'personal_login_acknowledged'],
    });
  });

  it('given a bad name, no sites, an http site, a bad username, a short or multi-line password or a bad TOTP, should refuse with the reason', () => {
    const reasons = [
      decide({ name: '  ' }),
      decide({ allowedOrigins: [] }),
      decide({ allowedOrigins: ['http://shop.example.com'] }),
      decide({ allowedOrigins: Array.from({ length: 11 }, (_, i) => `https://s${i}.example.com`) }),
      decide({ username: '' }),
      decide({ password: 'abc' }),
      decide({ password: 'line\nbreak' }),
      decide({ totp: 'not-a-seed' }),
    ].map((verdict) => (verdict.ok ? 'ok' : verdict.reason));
    assert({
      given: 'eight malformed logins',
      should: 'name each rule',
      actual: reasons,
      expected: ['name_invalid', 'origins_empty', 'origin_invalid', 'origins_too_many', 'username_invalid', 'password_invalid', 'password_invalid', 'totp_invalid'],
    });
  });
});
