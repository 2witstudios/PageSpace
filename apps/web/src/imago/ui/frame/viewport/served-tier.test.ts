import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { serializeTierCookie, servedTier } from './served-tier';

const IPHONE_APP = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const ANDROID_PHONE = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36';
const ANDROID_TABLET = 'Mozilla/5.0 (Linux; Android 15; SM-X910) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15';

describe('servedTier()', () => {
  test('a browser never seen before', () => {
    assert({
      given: 'the iOS app, an Android phone, an Android tablet, a Mac and no user agent',
      should: 'be a phone for the phones and desktop for the rest',
      actual: [IPHONE_APP, ANDROID_PHONE, ANDROID_TABLET, MAC, null].map((agent) => servedTier(undefined, agent)),
      expected: ['phone', 'phone', 'desktop', 'desktop', 'desktop'],
    });
  });

  test('a browser that has been here', () => {
    assert({
      given: 'a remembered frame, and words that are not one',
      should: 'use what it remembers over the user agent, and ignore what it cannot read',
      actual: [servedTier('desktop', IPHONE_APP), servedTier('phone', MAC), servedTier('narrow', MAC), servedTier('', IPHONE_APP)],
      expected: ['desktop', 'phone', 'desktop', 'phone'],
    });
  });
});

describe('serializeTierCookie()', () => {
  test('what is remembered', () => {
    assert({
      given: 'each tier a window can have',
      should: 'keep only whether it was a phone, for this host',
      actual: (['phone', 'narrow', 'overlay', 'desktop'] as const).map(serializeTierCookie),
      expected: ['phone', 'desktop', 'desktop', 'desktop'].map((tier) => `imago-tier=${tier}; path=/; max-age=31536000; SameSite=Lax`),
    });
  });
});
