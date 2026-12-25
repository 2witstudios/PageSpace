import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import { verifyOAuthState } from '../oauth-state';

const SECRET = 'test-oauth-state-secret';

function createState(data: Record<string, unknown>): string {
  const payload = JSON.stringify(data);
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('hex');
  return Buffer.from(JSON.stringify({ data, sig })).toString('base64');
}

describe('verifyOAuthState', () => {
  const originalEnv = process.env.OAUTH_STATE_SECRET;

  beforeEach(() => {
    process.env.OAUTH_STATE_SECRET = SECRET;
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.OAUTH_STATE_SECRET;
    } else {
      process.env.OAUTH_STATE_SECRET = originalEnv;
    }
    vi.restoreAllMocks();
  });

  it('returns valid for correctly signed state', () => {
    const state = createState({ returnUrl: '/dashboard', platform: 'web', timestamp: Date.now() });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('valid');
  });

  // The shell round-trip is what lets the OAuth callback deep-link back into
  // the desktop app that actually started the flow. If the schema dropped it,
  // a PageSpace Coder sign-in would silently hand its exchange code to
  // PageSpace — the callback defaults to that shell when none is present.
  it('round-trips the desktop shell that started the flow', () => {
    const state = createState({ platform: 'desktop', shell: 'coder', timestamp: Date.now() });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('valid');
    expect(result.status === 'valid' && result.data.shell).toBe('coder');
  });

  it('accepts state with no shell, as web, iOS and older desktop builds send', () => {
    const state = createState({ platform: 'desktop', timestamp: Date.now() });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('valid');
    expect(result.status === 'valid' && result.data.shell).toBeUndefined();
  });

  // The desktop app records a single-use exchange state before the sign-in
  // starts; the callback echoes it on the return deep link so the app completes
  // only the return for the sign-in it started.
  it('round-trips the desktop exchange state', () => {
    const exchangeState = 'a'.repeat(64);
    const state = createState({ platform: 'desktop', exchangeState, timestamp: Date.now() });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('valid');
    expect(result.status === 'valid' && result.data.exchangeState).toBe(exchangeState);
  });

  it('rejects state with an over-long exchange state as malformed', () => {
    const state = createState({ platform: 'desktop', exchangeState: 'x'.repeat(129), timestamp: Date.now() });
    expect(verifyOAuthState(state).status).toBe('malformed');
  });

  // Phase B of the Android parity epic. Before this, 'android' was not a value
  // the platform enum could take, so a signed state naming it was rejected as
  // malformed at the callback — which is why no server path could ever emit the
  // `pagespace://` handoff for Android and the custom-scheme intent filter
  // shipped inert.
  it('round-trips android as a platform', () => {
    const state = createState({ platform: 'android', timestamp: Date.now() });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('valid');
    expect(result.status === 'valid' && result.data.platform).toBe('android');
  });

  it('rejects a shell value that is not a known app', () => {
    const state = createState({ platform: 'desktop', shell: 'evil', timestamp: Date.now() });
    expect(verifyOAuthState(state).status).not.toBe('valid');
  });

  it('returns invalid_signature for tampered signature', () => {
    const state = Buffer.from(JSON.stringify({
      data: { returnUrl: '/dashboard' },
      sig: 'bad-signature',
    })).toString('base64');
    const result = verifyOAuthState(state);
    expect(result.status).toBe('invalid_signature');
  });

  // The HMAC covers all of `data`, including platform, so a state re-labelled
  // after signing no longer verifies.
  it('returns invalid_signature when the platform is flipped on an otherwise-valid state', () => {
    const now = Date.now();
    const data = { returnUrl: '/dashboard', platform: 'web', timestamp: now };
    const sig = crypto.createHmac('sha256', SECRET).update(JSON.stringify(data)).digest('hex');
    // Keep the original signature but swap the platform the server will read.
    const tampered = Buffer.from(
      JSON.stringify({ data: { ...data, platform: 'desktop' }, sig }),
    ).toString('base64');
    expect(verifyOAuthState(tampered).status).toBe('invalid_signature');
  });

  it('returns unsigned for state without sig field', () => {
    const state = Buffer.from(JSON.stringify({ returnUrl: '/custom' })).toString('base64');
    const result = verifyOAuthState(state);
    expect(result).toEqual({ status: 'unsigned', returnUrl: '/custom' });
  });

  it('returns malformed for unparseable state', () => {
    const result = verifyOAuthState('not-valid-base64!!!');
    expect(result.status).toBe('malformed');
  });

  it('returns invalid_signature when OAUTH_STATE_SECRET is missing', () => {
    delete process.env.OAUTH_STATE_SECRET;
    const state = createState({ returnUrl: '/dashboard' });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('invalid_signature');
  });

  it('returns expired for state older than 10 minutes', () => {
    const elevenMinutesAgo = Date.now() - 11 * 60 * 1000;
    const state = createState({ returnUrl: '/dashboard', platform: 'web', timestamp: elevenMinutesAgo });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('expired');
  });

  it('returns valid for state within 10-minute window', () => {
    const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;
    const state = createState({ returnUrl: '/dashboard', platform: 'web', timestamp: fiveMinutesAgo });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('valid');
  });

  it('returns malformed for state without timestamp', () => {
    const state = createState({ returnUrl: '/dashboard', platform: 'web' });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('malformed');
  });

  it('returns malformed for state with NaN timestamp', () => {
    const state = createState({ returnUrl: '/dashboard', platform: 'web', timestamp: NaN });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('malformed');
  });

  it('returns malformed for state with Infinity timestamp', () => {
    const state = createState({ returnUrl: '/dashboard', platform: 'web', timestamp: Infinity });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('malformed');
  });

  // Was `platform: 'android'`. Android is a supported client as of Phase B of
  // the Android parity epic (see the round-trip test above), so this now guards
  // the rule rather than a value that has since become legal.
  it('returns malformed for state with unknown platform value', () => {
    const state = createState({
      returnUrl: '/dashboard',
      platform: 'symbian',
      timestamp: Date.now(),
    });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('malformed');
  });

  it('returns malformed for deviceId longer than 128 chars', () => {
    const state = createState({
      platform: 'desktop',
      deviceId: 'x'.repeat(129),
      timestamp: Date.now(),
    });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('malformed');
  });

  it('returns malformed for returnUrl longer than 2048 chars', () => {
    const state = createState({
      returnUrl: '/' + 'a'.repeat(2048),
      platform: 'web',
      timestamp: Date.now(),
    });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('malformed');
  });

  it('returns malformed for deviceName longer than 255 chars', () => {
    const state = createState({
      platform: 'desktop',
      deviceId: 'dev-123',
      deviceName: 'n'.repeat(256),
      timestamp: Date.now(),
    });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('malformed');
  });

  it('round-trips inviteToken when present', () => {
    const now = Date.now();
    const state = createState({
      returnUrl: '/dashboard',
      platform: 'web',
      inviteToken: 'ps_invite_abc123def456ghi789jklm',
      timestamp: now,
    });
    const result = verifyOAuthState(state);
    expect(result).toEqual({
      status: 'valid',
      data: {
        returnUrl: '/dashboard',
        platform: 'web',
        inviteToken: 'ps_invite_abc123def456ghi789jklm',
        timestamp: now,
      },
    });
  });

  it('returns malformed for inviteToken longer than 128 chars', () => {
    const state = createState({
      returnUrl: '/dashboard',
      platform: 'web',
      inviteToken: 'ps_invite_' + 'x'.repeat(120),
      timestamp: Date.now(),
    });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('malformed');
  });

  it('returns malformed for empty inviteToken string', () => {
    const state = createState({
      returnUrl: '/dashboard',
      platform: 'web',
      inviteToken: '',
      timestamp: Date.now(),
    });
    const result = verifyOAuthState(state);
    expect(result.status).toBe('malformed');
  });

  it('extracts data fields from valid state', () => {
    const now = Date.now();
    const state = createState({
      returnUrl: '/settings',
      platform: 'desktop',
      deviceId: 'dev-123',
      deviceName: 'My Mac',
      timestamp: now,
    });
    const result = verifyOAuthState(state);
    expect(result).toEqual({
      status: 'valid',
      data: {
        returnUrl: '/settings',
        platform: 'desktop',
        deviceId: 'dev-123',
        deviceName: 'My Mac',
        timestamp: now,
      },
    });
  });
});
