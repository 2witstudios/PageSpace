// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { fakeWeb } from '../../test-support/fake-web';
import { click, mount, unmountAll } from '../../test-support/dom';
import { SwitchNotice } from './switch-notice';
import { SWITCH_NOTICE } from './switch-notice-model';
import { useSWRConfig } from 'swr';
import type { ScopedMutator } from 'swr';

afterEach(() => {
  unmountAll();
  delete (window as Window & { Capacitor?: unknown }).Capacitor;
});

const settle = (check: () => void): Promise<void> => act(() => vi.waitFor(check, { timeout: 1000, interval: 5 }));

const web = (show: boolean, dismiss: () => Response | Promise<Response> = () => Response.json({ ok: true })) =>
  fakeWeb({
    [`GET ${SWITCH_NOTICE}`]: () => Response.json({ show }),
    [`POST ${SWITCH_NOTICE}`]: dismiss,
  });

const cardOf = (container: HTMLElement) => container.querySelector('[data-switch-notice]');

describe('SwitchNotice', () => {
  test('first visit after the switch', async () => {
    const container = mount(
      <ImagoSWRProvider client={web(true).client}>
        <SwitchNotice />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (cardOf(container) === null) throw new Error('not shown');
    });
    assert({ given: 'a person the server says has not dismissed it', should: 'show the card', actual: cardOf(container) !== null, expected: true });
  });

  test('already dismissed', async () => {
    const fake = web(false);
    const container = mount(
      <ImagoSWRProvider client={fake.client}>
        <SwitchNotice />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (fake.count(`GET ${SWITCH_NOTICE}`) === 0) throw new Error('not loaded');
    });
    assert({ given: 'a dismissal on the server', should: 'never show it again', actual: cardOf(container), expected: null });
  });

  test.each(['Got it', 'Dismiss'])('dismissing with %s', async (name) => {
    const fake = web(true);
    const container = mount(
      <ImagoSWRProvider client={fake.client}>
        <SwitchNotice />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (cardOf(container) === null) throw new Error('not shown');
    });
    const button = [...container.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === name);
    if (!button) throw new Error(`no ${name} button`);
    await act(async () => click(button));
    await settle(() => {
      if (fake.count(`POST ${SWITCH_NOTICE}`) === 0) throw new Error('not posted');
    });
    assert({
      given: `${name} pressed`,
      should: 'hide the card at once and record the dismissal on the server',
      actual: [cardOf(container), fake.count(`POST ${SWITCH_NOTICE}`)],
      expected: [null, 1],
    });
  });

  test('a failed dismissal', async () => {
    const fake = web(true, () => new Response('nope', { status: 500 }));
    const container = mount(
      <ImagoSWRProvider client={fake.client}>
        <SwitchNotice />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (cardOf(container) === null) throw new Error('not shown');
    });
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Got it');
    if (!button) throw new Error('no Got it');
    await act(async () => click(button));
    await settle(() => {
      if (fake.count(`POST ${SWITCH_NOTICE}`) === 0) throw new Error('not posted');
    });
    assert({
      given: 'a dismissal the server could not record',
      should: 'still hide the card for this visit',
      actual: cardOf(container),
      expected: null,
    });
  });

  test('a failed dismissal, then the connection returns', async () => {
    const fake = web(true, () => new Response('nope', { status: 500 }));
    let revalidate: ScopedMutator | undefined;
    const Probe = () => {
      revalidate = useSWRConfig().mutate;
      return null;
    };
    const container = mount(
      <ImagoSWRProvider client={fake.client}>
        <Probe />
        <SwitchNotice />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (cardOf(container) === null) throw new Error('not shown');
    });
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Got it');
    if (!button) throw new Error('no Got it');
    await act(async () => click(button));
    await settle(() => {
      if (fake.count(`POST ${SWITCH_NOTICE}`) === 0) throw new Error('not posted');
    });
    const reads = fake.count(`GET ${SWITCH_NOTICE}`);
    await act(async () => {
      await revalidate?.(SWITCH_NOTICE);
    });
    await settle(() => {
      if (fake.count(`GET ${SWITCH_NOTICE}`) === reads) throw new Error('not re-read');
    });
    assert({
      given: 'a re-read that still says show after an unrecorded dismissal (a reconnect, a focus)',
      should: 'keep the card closed for this visit',
      actual: cardOf(container),
      expected: null,
    });
  });

  test('in the iOS or Android app', async () => {
    (window as Window & { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
    const container = mount(
      <ImagoSWRProvider client={web(true).client}>
        <SwitchNotice />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (cardOf(container) === null) throw new Error('not shown');
    });
    assert({
      given: 'the native app, where marketing pages would bring Pricing into the app',
      should: 'show the card without its links to the website',
      actual: container.querySelectorAll('[data-switch-notice] a').length,
      expected: 0,
    });
  });
});
