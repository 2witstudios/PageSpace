import { describe, it, expect } from 'vitest';
import { shouldSaveBrowserTimezone } from '../user-timezone';

describe('shouldSaveBrowserTimezone', () => {
  it('given no stored timezone, should save the browser one', () => {
    expect(shouldSaveBrowserTimezone({ stored: null, storedSource: null, browser: 'Asia/Tokyo' })).toBe(true);
  });

  it('given a stored browser timezone that differs from the browser now, should save the new one', () => {
    expect(shouldSaveBrowserTimezone({ stored: 'Europe/London', storedSource: 'browser', browser: 'Asia/Tokyo' })).toBe(true);
  });

  it('given a legacy timezone written by Pulse (no source), should keep it in step with the browser', () => {
    expect(shouldSaveBrowserTimezone({ stored: 'Europe/London', storedSource: null, browser: 'Asia/Tokyo' })).toBe(true);
  });

  it('given the same timezone, should not write', () => {
    expect(shouldSaveBrowserTimezone({ stored: 'Asia/Tokyo', storedSource: 'browser', browser: 'Asia/Tokyo' })).toBe(false);
  });

  it('given a timezone the person picked by hand, should never overwrite it from the browser', () => {
    expect(shouldSaveBrowserTimezone({ stored: 'America/New_York', storedSource: 'manual', browser: 'Asia/Tokyo' })).toBe(false);
  });

  it('given a stored value that is not a real timezone, should replace it even if it was manual', () => {
    expect(shouldSaveBrowserTimezone({ stored: 'Nowhere/Land', storedSource: 'manual', browser: 'Asia/Tokyo' })).toBe(true);
  });

  it('given a browser value that is not a real timezone, should not write it', () => {
    expect(shouldSaveBrowserTimezone({ stored: null, storedSource: null, browser: 'Nowhere/Land' })).toBe(false);
  });
});
