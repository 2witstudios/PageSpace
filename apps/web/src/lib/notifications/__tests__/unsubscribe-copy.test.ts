import { describe, it, expect } from 'vitest';
import { NOTIFICATION_TYPE_LABELS, NOTIFICATION_PREFERENCES_HREF } from '../unsubscribe-copy';

describe('unsubscribe-copy', () => {
  it('given the shared label map, should label the three email types the edge pages show', () => {
    expect(NOTIFICATION_TYPE_LABELS.NEW_DIRECT_MESSAGE).toBe('Direct Messages');
    expect(NOTIFICATION_TYPE_LABELS.PAGE_SHARED).toBe('Page Shared');
    expect(NOTIFICATION_TYPE_LABELS.PRODUCT_UPDATE).toBe('Product Updates');
  });

  it('should point preference links at the account notifications screen', () => {
    expect(NOTIFICATION_PREFERENCES_HREF).toBe('/account/notifications');
  });
});
