// @vitest-environment jsdom
import { createElement as h, useEffect } from 'react';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { click, mount, unmountAll } from '../../test-support/dom';
import { renderBannerSlot } from './banner-slot.render';
import { PhoneInviteFailedBanner, useInviteFailedBanner } from './invite-failed-banner';

vi.mock('@/imago/routing/navigation', () => ({ useSearchParams: () => new URLSearchParams(window.location.search) }));

function Slot() {
  return h('div', null, renderBannerSlot(useInviteFailedBanner()));
}

const open = (address: string) => {
  window.history.replaceState(null, '', address);
  return mount(<Slot />);
};
const settled = () => new Promise((done) => setTimeout(done));
const banner = (container: HTMLElement) => container.querySelector('[data-banner="inviteFailed"]');

afterEach(unmountAll);

describe('useInviteFailedBanner()', () => {
  test('a reason sign-in put on the address', async () => {
    const container = open('/d/home?scope=all&inviteError=TOKEN_EXPIRED');
    await settled();
    const said = banner(container)?.textContent?.includes('That invite has expired.');
    const address = window.location.pathname + window.location.search;
    unmountAll();
    const again = mount(<PhoneInviteFailedBanner />);
    const kept = banner(again) !== null;
    const dismiss = again.querySelector('button');
    if (dismiss) click(dismiss);

    assert({
      given: 'an expired invite, the shell turning into a phone, then Dismiss',
      should: 'say so, take the reason off the address, stay on the phone, and go away when dismissed',
      actual: [said, address, kept, banner(again)],
      expected: [true, '/d/home?scope=all', true, null],
    });
  });

  test('the page load, when Next takes over history.replaceState in an effect above the shell', async () => {
    window.history.replaceState(null, '', '/d/home?inviteError=nonsense');
    const browsers = window.history.replaceState;
    const calls: string[] = [];
    window.history.replaceState = () => void calls.push('browser');
    function NextRouter() {
      useEffect(() => {
        window.history.replaceState = () => void calls.push('router');
      }, []);
      return <Slot />;
    }
    mount(<NextRouter />);
    await settled();
    window.history.replaceState = browsers;

    assert({
      given: 'a reason on the first address',
      should: 'tidy the address through the router only, so Back keeps working',
      actual: calls,
      expected: ['router'],
    });
  });

  test('a reason that is not ours', () => {
    const container = open('/d/home?inviteError=Call+555-0100+to+fix+your+account');

    assert({
      given: 'other text in the address',
      should: 'show nothing',
      actual: [banner(container), container.textContent],
      expected: [null, ''],
    });
  });
});
