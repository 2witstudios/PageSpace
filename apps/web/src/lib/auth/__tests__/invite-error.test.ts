import { describe, expect, it } from 'vitest';
import { inviteErrorMessage, withInviteError } from '../invite-error';

describe('inviteErrorMessage', () => {
  it.each([
    ['TOKEN_EXPIRED', /expired/],
    ['TOKEN_CONSUMED', /already been used/],
    ['EMAIL_MISMATCH', /different email address/],
    ['TOKEN_NOT_FOUND', /can’t be found/],
    ['GUEST_APPROVAL_PENDING', /approve/],
    ['ORG_LAPSED', /lapsed/],
  ])('explains %s', (code, sentence) => {
    expect(inviteErrorMessage(code)).toMatch(sentence);
  });

  it.each([null, undefined, '', 'token_expired', 'Call 555-0100 to fix your account', 'toString', '__proto__'])('says nothing for %s', (code) => {
    expect(inviteErrorMessage(code)).toBeNull();
  });
});

describe('withInviteError', () => {
  it('adds a known code, keeping the query and fragment', () => {
    expect(withInviteError('/d', 'TOKEN_EXPIRED')).toBe('/d?inviteError=TOKEN_EXPIRED');
    expect(withInviteError('/d/x?scope=all#top', 'TOKEN_EXPIRED')).toBe('/d/x?scope=all&inviteError=TOKEN_EXPIRED#top');
  });

  it.each([null, undefined, 'nonsense'])('leaves the address alone for %s', (code) => {
    expect(withInviteError('/d', code)).toBe('/d');
  });

  it('leaves the invite page alone, which says why itself', () => {
    expect(withInviteError('/invite/abc', 'TOKEN_EXPIRED')).toBe('/invite/abc');
  });
});
