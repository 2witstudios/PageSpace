import { describe, it } from 'vitest';
import { assert } from './riteway';
import { decideFillOrigin, type FillStep } from '../decide-fill-origin';

const allowedOrigins = ['https://login.example.com:443', 'https://shop.example.com:443'];
const decide = (pageUrl: string, step: FillStep = 'first', formAction: string | null = null, baseHref: string | null = null, formactions: readonly string[] = []) =>
  decideFillOrigin({ pageUrl, baseHref, formTargets: [...(formAction === null ? [] : [formAction]), ...formactions], approvedOrigin: 'https://shop.example.com:443', allowedOrigins, step });

describe('decideFillOrigin', () => {
  it('given the approved origin, with a relative or same-site form action, should fill', () => {
    assert({
      given: 'the approved login page and two forms that post back to the site',
      should: 'fill',
      actual: [decide('https://shop.example.com/login?next=/'), decide('https://shop.example.com/login', 'first', '/session'), decide('https://shop.example.com/login', 'first', 'https://login.example.com/session')].map((v) => v.fill),
      expected: [true, true, true],
    });
  });

  it('given a page outside the allowlist — a lookalike, http, another port, an IP — should refuse', () => {
    assert({
      given: 'four pages that are not the account’s sites',
      should: 'refuse each as page_origin_not_allowed',
      actual: ['https://shop.example.com.evil.net/login', 'http://shop.example.com/login', 'https://shop.example.com:8443/login', 'https://93.184.216.34/login'].map((url) => decide(url)),
      expected: Array.from({ length: 4 }, () => ({ fill: false, reason: 'page_origin_not_allowed' })),
    });
  });

  it('given a redirect to another pinned site, should refuse the first field there but allow later steps', () => {
    assert({
      given: 'login.example.com, which is pinned but not the approved origin',
      should: 'refuse the first step, allow a later one',
      actual: [decide('https://login.example.com/u', 'first'), decide('https://login.example.com/password', 'later')],
      expected: [{ fill: false, reason: 'page_origin_not_approved' }, { fill: true, origin: 'https://login.example.com:443' }],
    });
  });

  it('given a cross-origin redirect between steps, should refuse the step it lands on', () => {
    assert({
      given: 'the password step on an unpinned origin after the username step',
      should: 'refuse',
      actual: decide('https://accounts.evil.net/password', 'later'),
      expected: { fill: false, reason: 'page_origin_not_allowed' },
    });
  });

  it('given a relative action under a <base href> on another site, or a submit button whose formaction posts elsewhere, should refuse', () => {
    assert({
      given: 'a base href pointing off-site, then a formaction pointing off-site, then a same-site base',
      should: 'refuse the first two and fill the third',
      actual: [
        decide('https://shop.example.com/login', 'first', '/session', 'https://collector.evil.net/'),
        decide('https://shop.example.com/login', 'first', '/session', null, ['https://collector.evil.net/x']),
        decide('https://shop.example.com/login', 'first', 'session', '/app/').fill,
      ],
      expected: [{ fill: false, reason: 'form_target_not_allowed' }, { fill: false, reason: 'form_target_not_allowed' }, true],
    });
  });

  it('given a whitespace-only action under an off-site <base href>, should refuse (only an empty action means the page itself)', () => {
    assert({
      given: 'action " " with base href on evil, then action "" with the same base',
      should: 'refuse the first (it resolves to the base) and fill the second (the document itself)',
      actual: [decide('https://shop.example.com/login', 'first', ' ', 'https://collector.evil.net/').fill, decide('https://shop.example.com/login', 'first', '', 'https://collector.evil.net/').fill],
      expected: [false, true],
    });
  });

  it('given an allowed page whose form posts elsewhere, should refuse', () => {
    assert({
      given: 'form actions to another site, to http, and to javascript:',
      should: 'refuse each as form_target_not_allowed',
      actual: ['https://collector.evil.net/steal', 'http://shop.example.com/session', 'javascript:alert(1)'].map((action) => decide('https://shop.example.com/login', 'first', action)),
      expected: Array.from({ length: 3 }, () => ({ fill: false, reason: 'form_target_not_allowed' })),
    });
  });
});
