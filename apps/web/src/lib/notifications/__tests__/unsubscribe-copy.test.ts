import { describe, it, expect, afterEach, vi } from 'vitest';
import { NOTIFICATION_TYPE_LABELS, getNotificationPreferencesHref } from '../unsubscribe-copy';

describe('unsubscribe-copy', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('given the shared label map, should label the three email types the edge pages show', () => {
    expect(NOTIFICATION_TYPE_LABELS.NEW_DIRECT_MESSAGE).toBe('Direct Messages');
    expect(NOTIFICATION_TYPE_LABELS.PAGE_SHARED).toBe('Page Shared');
    expect(NOTIFICATION_TYPE_LABELS.PRODUCT_UPDATE).toBe('Product Updates');
  });

  it('given Imago is not served here, should point preference links at the classic settings page', () => {
    expect(getNotificationPreferencesHref(false)).toBe('/settings/notifications');
  });

  it('given Imago is served here, should point preference links at /imago/account/notifications', () => {
    expect(getNotificationPreferencesHref(true)).toBe('/imago/account/notifications');
  });
});
