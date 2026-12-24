import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { classifyGoogleAzp } from '../google-azp';

describe('classifyGoogleAzp', () => {
  const origEnv = { ...process.env };
  beforeEach(() => {
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'web-client.apps.googleusercontent.com';
    process.env.GOOGLE_OAUTH_IOS_CLIENT_ID = 'ios-client.apps.googleusercontent.com';
  });
  afterEach(() => {
    process.env = { ...origEnv };
  });

  it("returns 'missing' when azp is absent", () => {
    expect(classifyGoogleAzp(undefined)).toBe('missing');
    expect(classifyGoogleAzp(null)).toBe('missing');
    expect(classifyGoogleAzp('')).toBe('missing');
  });

  it("returns 'web' for the web client id and 'ios' for the iOS client id", () => {
    expect(classifyGoogleAzp('web-client.apps.googleusercontent.com')).toBe('web');
    expect(classifyGoogleAzp('ios-client.apps.googleusercontent.com')).toBe('ios');
  });

  it("returns 'other' for an unrecognized azp (e.g. an Android client)", () => {
    expect(classifyGoogleAzp('android-client.apps.googleusercontent.com')).toBe('other');
  });

  it("returns 'other' for the iOS id when none is configured", () => {
    delete process.env.GOOGLE_OAUTH_IOS_CLIENT_ID;
    expect(classifyGoogleAzp('ios-client.apps.googleusercontent.com')).toBe('other');
  });
});
