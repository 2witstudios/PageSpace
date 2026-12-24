import { describe, it, expect, vi } from 'vitest';
import { createAlertOperators, withoutRequest } from '../operator-alert';

describe('createAlertOperators', () => {
  it('given two customers paid for the same slug, should raise two separate issues', () => {
    const capture = vi.fn();
    const alertOperators = createAlertOperators(capture);

    alertOperators('paid, no tenant', { slug: 'acme', stripeSubscriptionId: 'sub_1' });
    alertOperators('paid, no tenant', { slug: 'acme', stripeSubscriptionId: 'sub_2' });

    const [first, second] = capture.mock.calls.map(([, context]) => context);
    expect(first).toMatchObject({ level: 'fatal', tags: { alert: 'operator' }, extra: { slug: 'acme' } });
    expect(first.fingerprint).not.toEqual(second.fingerprint);
  });

  it('given Sentry throws, should log instead of throwing', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alertOperators = createAlertOperators(() => { throw new Error('no client'); });

    expect(() => alertOperators('paid, no tenant', { slug: 'acme' })).not.toThrow();
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

describe('withoutRequest', () => {
  it('given an event raised while handling a request, should drop the request and the breadcrumbs', () => {
    const event = {
      message: 'paid, no tenant',
      request: { data: '{"customer_email":"owner@acme.com"}' },
      breadcrumbs: [{ message: 'owner@acme.com' }],
    };

    expect(withoutRequest(event).message).toBe('paid, no tenant');
    expect(JSON.stringify(withoutRequest(event))).not.toContain('owner@acme.com');
  });
});
