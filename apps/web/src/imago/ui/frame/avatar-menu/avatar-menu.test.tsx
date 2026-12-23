// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { fakeWeb } from '../../test-support/fake-web';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { mount, unmountAll } from '../../test-support/dom';

// The network path of sign-out (device token, web's logout, then sign-in) is
// proven in lib/auth/sign-out.test.ts and browser-sign-out.test.ts; here the
// menu has only to start it.
const signOutOfBrowser = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/imago/lib/auth/browser-sign-out', () => ({ signOutOfBrowser }));
// The switcher itself is proven in its own suites, against the theme provider.
vi.mock('@/imago/ui/components/theme-switcher/theme-switcher', () => ({
  ThemeSwitcher: () => h('div', { role: 'radiogroup', 'aria-label': 'Theme' }),
}));
vi.mock('@/imago/ui/components/text-size-switcher/text-size-switcher', () => ({
  TextSizeSwitcher: () => h('div', { role: 'group', 'aria-label': 'Text size' }),
}));
// The live balance (retained useCreditBalance): /api/credits through the SWR provider, then the
// realtime socket's credits:updated pushes. A stand-in socket lets a test push a new balance.
const live = vi.hoisted(() => {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const socket = {
    on: (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, (handlers.get(event) ?? new Set()).add(handler));
    },
    off: (event: string, handler: (payload: unknown) => void) => {
      handlers.get(event)?.delete(handler);
    },
  };
  const store = { socket, connect: async () => {} };
  return {
    store,
    emit: (event: string, payload: unknown) => handlers.get(event)?.forEach((handler) => handler(payload)),
  };
});
vi.mock('@/imago/retained/stores/useSocketStore', () => ({
  useSocketStore: (select: (store: typeof live.store) => unknown) => select(live.store),
}));

const { AvatarMenu } = await import('./avatar-menu');
const { ME, profileFrom } = await import('./profile');

const settle = (check: () => void): Promise<void> => act(() => vi.waitFor(check, { timeout: 1000, interval: 5 }));

const CREDITS_BODY = {
  billingEnabled: true,
  subscriptionTier: 'pro',
  // Cents of credit value, as /api/credits sends them: 6,120 cents is 612 credits.
  monthly: { remaining: 6120, allowance: 9000, periodEnd: '2026-11-03T12:00:00.000Z' },
  topup: { remaining: 0 },
  debt: 0,
  spendable: 6120,
  reserved: 0,
};

const web = (verified: boolean, credits: Record<string, unknown> = CREDITS_BODY) =>
  fakeWeb({
    [`GET ${ME}`]: () => Response.json({ id: 'user-1', name: 'Ada Lovelace', email: 'ada@example.com', image: '/api/avatar/user-1.png', emailVerified: verified ? '2026-01-02T03:04:05.000Z' : null, canSendVerificationEmail: true }),
    'GET /api/credits': () => Response.json(credits),
  });

const rowsOf = (container: HTMLElement) =>
  [...container.querySelectorAll('ul[aria-label="Account"] > li')].map((item) => item.textContent?.replace(/\s+/g, ' ').trim());

beforeEach(() => {
  signOutOfBrowser.mockClear();
});

afterEach(() => {
  unmountAll();
});

describe('AvatarMenu', () => {
  test('the signed-in user, the credits card and the rows', async () => {
    const fake = web(true);
    const container = mount(
      <ImagoSWRProvider client={fake.client}>
        <AvatarMenu />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (!container.textContent?.includes('Ada Lovelace') || !container.textContent?.includes('612 credits')) throw new Error('not loaded');
    });

    assert({
      given: 'the profile from /api/auth/me and the balance from /api/credits',
      should: 'load each once, draw the avatar from its same-origin picture, show the total and the next grant, and list the account rows',
      actual: [
        fake.count(`GET ${ME}`),
        fake.count('GET /api/credits'),
        container.querySelector('summary img')?.getAttribute('src'),
        container.textContent?.includes('ada@example.com'),
        container.textContent?.includes('612 credits900 more on Nov 3'),
        rowsOf(container).at(-1),
        container.querySelectorAll('a[href="/account/profile"]').length,
      ],
      expected: [1, 1, '/api/avatar/user-1.png', true, true, 'Log out', 1],
    });
  });

  test('Verify Email resends the verification mail and closes the menu', async () => {
    const fake = fakeWeb({
      [`GET ${ME}`]: () => Response.json({ id: 'user-1', name: 'Ada Lovelace', email: 'ada@example.com', emailVerified: null, canSendVerificationEmail: true }),
      'GET /api/credits': () => Response.json(CREDITS_BODY),
      'POST /api/auth/resend-verification': () => Response.json({ message: 'sent' }),
    });
    const container = mount(
      <ImagoSWRProvider client={fake.client}>
        <AvatarMenu />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (!rowsOf(container).some((row) => row?.startsWith('Verify Email'))) throw new Error('no row');
    });
    const verify = [...container.querySelectorAll('ul[aria-label="Account"] button')].find((button) => button.textContent?.startsWith('Verify Email'));
    act(() => (verify as HTMLButtonElement).click());
    await settle(() => {
      if (fake.count('POST /api/auth/resend-verification') === 0) throw new Error('not resent');
    });
    assert({
      given: 'Verify Email pressed',
      should: 'post the resend once and close the menu',
      actual: [fake.count('POST /api/auth/resend-verification'), container.querySelector('details')?.hasAttribute('open')],
      expected: [1, false],
    });
  });

  test('a verified account has no Verify Email row', async () => {
    const container = mount(
      <ImagoSWRProvider client={web(true).client}>
        <AvatarMenu />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (!container.textContent?.includes('Ada Lovelace')) throw new Error('not loaded');
    });

    assert({
      given: 'a verified email',
      should: 'leave out the Verify Email row',
      actual: rowsOf(container).some((row) => row?.startsWith('Verify Email')),
      expected: false,
    });
  });

  test('a credits:updated push updates the card', async () => {
    const fake = web(true);
    const container = mount(
      <ImagoSWRProvider client={fake.client}>
        <AvatarMenu />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (!container.textContent?.includes('612 credits')) throw new Error('not loaded');
    });
    // A turn settles: the server pushes the authoritative balance (no subscriptionTier).
    act(() => {
      live.emit('credits:updated', {
        billingEnabled: true,
        monthly: { remaining: 5980, allowance: 9000, periodEnd: '2026-11-03T12:00:00.000Z' },
        topup: { remaining: 0 },
        debt: 0,
        spendable: 5980,
        reserved: 0,
      });
    });
    await settle(() => {
      if (!container.textContent?.includes('598 credits')) throw new Error('not updated');
    });
    const card = container.querySelector('[data-credits-card]')?.textContent?.replace(/\s+/g, ' ').trim();

    assert({
      given: 'a credits:updated push after a turn',
      should: 'show the pushed total on the card, keep the plan, and not refetch the balance',
      actual: [card, fake.count('GET /api/credits')],
      expected: ['CreditsPro598 credits900 more on Nov 3Buy credits', 1],
    });
  });

  test('a claimed agent, after a push', async () => {
    const container = mount(
      <ImagoSWRProvider client={web(true, { ...CREDITS_BODY, billedTo: { userId: 'owner-1', name: 'Grace Hopper' } }).client}>
        <AvatarMenu />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (!container.textContent?.includes('612 credits')) throw new Error('not loaded');
    });
    const { subscriptionTier: _tier, ...pushed } = { ...CREDITS_BODY, monthly: { ...CREDITS_BODY.monthly, remaining: 5980 }, spendable: 5980 };
    act(() => live.emit('credits:updated', pushed));
    await settle(() => {
      if (!container.textContent?.includes('598 credits')) throw new Error('not updated');
    });

    assert({
      given: 'a balance billed to an owner, then a push, which never says whose balance it is',
      should: 'still name the owner and offer no purchase',
      actual: container.querySelector('[data-credits-card]')?.textContent?.replace(/\s+/g, ' ').trim(),
      expected: 'CreditsPro598 credits900 more on Nov 3Billed to Grace Hopper',
    });
  });

  test('an unclaimed agent', async () => {
    const fake = fakeWeb({
      [`GET ${ME}`]: () => Response.json({ id: 'agent-1', name: 'Helper', email: 'agent-1@example.com', emailVerified: null, accountType: 'agent', agent: { ownerUserId: null } }),
      'GET /api/credits': () => Response.json({ ...CREDITS_BODY, billedTo: null }),
    });
    const container = mount(
      <ImagoSWRProvider client={fake.client}>
        <AvatarMenu />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (!container.textContent?.includes('Helper') || !container.textContent?.includes('612 credits')) throw new Error('not loaded');
    });

    assert({
      given: 'an agent no human pays for yet, on a server that sells credits',
      should: 'offer neither Buy credits nor Billing',
      actual: [container.textContent?.includes('Buy credits'), rowsOf(container).some((row) => row?.startsWith('Billing'))],
      expected: [false, false],
    });
  });

  test('Log out', () => {
    const container = mount(<AvatarMenu />);
    const button = [...container.querySelectorAll('button')].find((element) => element.textContent === 'Log out');
    act(() => button?.click());
    act(() => button?.click());

    assert({
      given: 'Log out pressed twice',
      should: 'start the browser’s sign-out once and disable the button',
      actual: [signOutOfBrowser.mock.calls.length, button?.disabled],
      expected: [1, true],
    });
  });
});

describe('profileFrom()', () => {
  test('what /api/auth/me says', () => {
    assert({
      given: 'a name, an email and a same-origin picture; an off-site picture; a blank name; and no body',
      should: 'keep only a non-empty name, the email and a same-origin path',
      actual: [
        profileFrom({ name: 'Ada', email: 'ada@x.io', image: '/a.png' }),
        profileFrom({ name: 'Ada', image: 'https://evil.example/a.png' }),
        profileFrom({ name: ' ', image: '//evil.example/a.png' }),
        profileFrom(undefined),
      ],
      expected: [
        { name: 'Ada', email: 'ada@x.io', image: '/a.png', mustVerifyEmail: false, agent: null },
        { name: 'Ada', email: null, image: null, mustVerifyEmail: false, agent: null },
        { name: null, email: null, image: null, mustVerifyEmail: false, agent: null },
        { name: null, email: null, image: null, mustVerifyEmail: false, agent: null },
      ],
    });
  });

  test('an AI agent', () => {
    const agent = (ownerUserId: string | null) => profileFrom({ accountType: 'agent', emailVerified: null, canSendVerificationEmail: true, agent: { ownerUserId } });
    assert({
      given: 'an unclaimed and a claimed agent, neither with a verified email',
      should: 'say which is claimed, and ask neither to verify: an agent has no inbox',
      actual: [agent(null), agent('owner-1')].map(({ agent: status, mustVerifyEmail }) => [status, mustVerifyEmail]),
      expected: [[{ claimed: false }, false], [{ claimed: true }, false]],
    });
  });
});
