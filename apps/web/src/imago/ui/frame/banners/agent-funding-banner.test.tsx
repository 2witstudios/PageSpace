// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { fakeWeb } from '../../test-support/fake-web';
import { mount, unmountAll } from '../../test-support/dom';

vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => ({ refresh: () => {} }), useSearchParams: () => new URLSearchParams() }));

const { AppBanner } = await import('./app-banner');

const settle = (check: () => void): Promise<void> => act(() => vi.waitFor(check, { timeout: 1000, interval: 5 }));

/** The banner the shell shows for one /api/auth/me body, as the route sends it. */
const bannerFor = async (profile: Record<string, unknown>) => {
  const fake = fakeWeb({ 'GET /api/auth/me': () => Response.json({ id: 'u', name: 'Ada', email: 'ada@example.com', image: null, canSendVerificationEmail: true, ...profile }) });
  const container = mount(<ImagoSWRProvider client={fake.client}><AppBanner /></ImagoSWRProvider>);
  await settle(() => {
    if (fake.count('GET /api/auth/me') === 0) throw new Error('not requested');
  });
  await act(async () => {});
  const banner = container.querySelector('[data-slot="banner"]');
  const shown = [banner?.getAttribute('data-banner') ?? null, banner?.querySelector('a')?.getAttribute('href') ?? null, banner?.textContent ?? ''];
  unmountAll();
  return shown;
};

afterEach(unmountAll);

describe('the shell banner by account (IMX-3.47)', () => {
  test('an agent and a person each get their own notice', async () => {
    const agent = (ownerUserId: string | null) => ({ accountType: 'agent', emailVerified: null, agent: { ownerUserId, claimedAt: null, source: null } });

    assert({
      given: 'an unclaimed agent',
      should: 'say it has no AI credits and link to its claim link, never ask it to verify an email',
      actual: await bannerFor(agent(null)),
      expected: ['agentFunding', '/account/profile#agent-identity', 'This agent has no AI credits. Share your claim link to get funded.Get claim link'],
    });
    assert({
      given: 'a claimed agent, whose email also stays unverified',
      should: 'show no banner',
      actual: await bannerFor(agent('owner-1')),
      expected: [null, null, ''],
    });
    assert({
      given: 'a person whose email is unverified (the route sends null)',
      should: 'ask them to verify it',
      actual: (await bannerFor({ accountType: 'human', emailVerified: null }))[0],
      expected: 'verifyEmail',
    });
    assert({
      given: 'a person who verified their email (the route sends when)',
      should: 'show no banner',
      actual: await bannerFor({ accountType: 'human', emailVerified: '2026-01-02T03:04:05.000Z' }),
      expected: [null, null, ''],
    });
  });
});
