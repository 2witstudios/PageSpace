import { describe, it, expect } from 'vitest';
import { buildOAuthSigninBody, buildPostNativeAuthRedirect } from '../useOAuthSignIn';

describe('buildOAuthSigninBody', () => {
  it('serializes web device info without inviteToken', () => {
    const body = buildOAuthSigninBody({
      platform: 'web',
      deviceId: 'dev-123',
      deviceName: 'Chrome on macOS',
    });
    expect(body).toEqual({
      platform: 'web',
      deviceId: 'dev-123',
      deviceName: 'Chrome on macOS',
    });
  });

  it('includes inviteToken when provided', () => {
    const body = buildOAuthSigninBody({
      platform: 'web',
      deviceId: 'dev-123',
      deviceName: 'Chrome',
      inviteToken: 'ps_invite_abc123def456',
    });
    expect(body.inviteToken).toBe('ps_invite_abc123def456');
  });

  it('omits inviteToken when undefined', () => {
    const body = buildOAuthSigninBody({
      platform: 'desktop',
      deviceId: 'dev-1',
      deviceName: 'My Mac',
    });
    expect(body).not.toHaveProperty('inviteToken');
  });

  it('omits inviteToken when empty string', () => {
    const body = buildOAuthSigninBody({
      platform: 'web',
      deviceId: 'dev-1',
      deviceName: 'Browser',
      inviteToken: '',
    });
    expect(body).not.toHaveProperty('inviteToken');
  });

  it('includes returnUrl when provided', () => {
    const body = buildOAuthSigninBody({
      platform: 'web',
      deviceId: 'dev-1',
      deviceName: 'Browser',
      returnUrl: '/s/tok-abc123',
    });
    expect(body.returnUrl).toBe('/s/tok-abc123');
  });

  it('omits returnUrl when undefined', () => {
    const body = buildOAuthSigninBody({
      platform: 'web',
      deviceId: 'dev-1',
      deviceName: 'Browser',
    });
    expect(body).not.toHaveProperty('returnUrl');
  });

  it('includes the exchange state when provided', () => {
    const body = buildOAuthSigninBody({
      platform: 'desktop',
      deviceId: 'dev-1',
      deviceName: 'My Mac',
      exchangeState: 'exchange-state-abc',
    });
    expect(body.exchangeState).toBe('exchange-state-abc');
  });

  it('omits the exchange state when undefined', () => {
    const body = buildOAuthSigninBody({
      platform: 'desktop',
      deviceId: 'dev-1',
      deviceName: 'My Mac',
    });
    expect(body).not.toHaveProperty('exchangeState');
  });
});

describe('buildPostNativeAuthRedirect', () => {
  it('routes to drive-specific dashboard when an invite was consumed', () => {
    expect(buildPostNativeAuthRedirect({ invitedDriveId: 'drive-123' }))
      .toBe('/d/drive-123?invited=1');
  });

  it('invite-consumed wins over isNewUser welcome', () => {
    expect(buildPostNativeAuthRedirect({ isNewUser: true, invitedDriveId: 'drive-123' }))
      .toBe('/d/drive-123?invited=1');
  });

  it('routes new users to welcome when no invite', () => {
    expect(buildPostNativeAuthRedirect({ isNewUser: true }))
      .toBe('/d?welcome=true');
  });

  it('falls back to /d for existing users without invites', () => {
    expect(buildPostNativeAuthRedirect({})).toBe('/d');
    expect(buildPostNativeAuthRedirect({ isNewUser: false })).toBe('/d');
  });

  it('treats null invitedDriveId as no-invite', () => {
    expect(buildPostNativeAuthRedirect({ invitedDriveId: null })).toBe('/d');
  });

  it('uses returnUrl when no invite was consumed and user is not new', () => {
    expect(buildPostNativeAuthRedirect({ returnUrl: '/s/tok-abc' })).toBe('/s/tok-abc');
  });

  it('uses returnUrl over welcome redirect when user is new but has no invite', () => {
    expect(buildPostNativeAuthRedirect({ isNewUser: true, returnUrl: '/s/tok-abc' })).toBe('/s/tok-abc');
  });

  it('carries the reason an invite could not be used, wherever the person lands', () => {
    expect(buildPostNativeAuthRedirect({ inviteError: 'TOKEN_EXPIRED' })).toBe('/d?inviteError=TOKEN_EXPIRED');
    expect(buildPostNativeAuthRedirect({ isNewUser: true, inviteError: 'TOKEN_EXPIRED' })).toBe('/d?welcome=true&inviteError=TOKEN_EXPIRED');
    expect(buildPostNativeAuthRedirect({ inviteError: 'made up' })).toBe('/d');
  });

  it('invite-consumed drive wins over returnUrl', () => {
    expect(buildPostNativeAuthRedirect({ invitedDriveId: 'drive-123', returnUrl: '/s/tok-abc' }))
      .toBe('/d/drive-123?invited=1');
  });
});
