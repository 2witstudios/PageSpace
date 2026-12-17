import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { nativeLinkAction, type LinkClick } from './native-links';

const ORIGIN = 'https://pagespace.ai';

const click = (href: string, overrides: Partial<LinkClick> = {}): LinkClick => ({
  href,
  target: '_blank',
  defaultPrevented: false,
  button: 0,
  modified: false,
  ...overrides,
});

describe('nativeLinkAction()', () => {
  test('another site', () => {
    assert({
      given: 'a new-tab link to another site (a chat reply citing the web)',
      should: 'open it in the in-app browser, not Safari',
      actual: nativeLinkAction(click('https://example.com/a?b=1#c'), ORIGIN),
      expected: { kind: 'external', url: 'https://example.com/a?b=1#c' },
    });
  });

  test('an imago address', () => {
    assert({
      given: "a new-tab link to an imago page (Open in new tab, the files browser)",
      should: "route there inside imago, basePath-relative as Next's router wants it",
      actual: nativeLinkAction(click(`${ORIGIN}/imago/d1/files/p1?scope=all#h`), ORIGIN),
      expected: { kind: 'route', path: '/d1/files/p1?scope=all#h' },
    });

    assert({
      given: 'a new-tab link to bare /imago',
      should: 'route to the index',
      actual: nativeLinkAction(click(`${ORIGIN}/imago`), ORIGIN),
      expected: { kind: 'route', path: '/' },
    });
  });

  test("a classic page imago has its own screen for", () => {
    assert({
      given: 'a new-tab link to a classic dashboard page',
      should: "route to imago's screen for it, as imago's own links translate classic addresses",
      actual: nativeLinkAction(click(`${ORIGIN}/dashboard/d1/p1`), ORIGIN),
      expected: { kind: 'route', path: '/d1/files/p1' },
    });
  });

  test('another page on this origin', () => {
    assert({
      given: 'a new-tab link to a same-origin page imago does not draw (a file download, a published page)',
      should: 'open it in this WebView, which holds the session Safari lacks',
      actual: nativeLinkAction(click(`${ORIGIN}/api/files/f1/download`), ORIGIN),
      expected: { kind: 'document', url: `${ORIGIN}/api/files/f1/download` },
    });
  });

  test('a legal page on this origin', () => {
    for (const path of ['/terms', '/privacy', '/cookies', '/subprocessors']) {
      assert({
        given: `a new-tab link to ${path}, which the marketing site serves on this host`,
        should: 'open it embedded (no Pricing nav, App Store 3.1.1) in the in-app browser, as MarketingLink does',
        actual: nativeLinkAction(click(`${ORIGIN}${path}#section`), ORIGIN),
        expected: { kind: 'external', url: `${ORIGIN}${path}?embed=1#section` },
      });
    }
  });

  test('links left alone', () => {
    const cases: [string, LinkClick][] = [
      ['a link that opens in place (the WebView keeps it)', click(`${ORIGIN}/imago/d1`, { target: '' })],
      ['a link a component already handled', click('https://example.com', { defaultPrevented: true })],
      ['a mail link (the system hands it to Mail)', click('mailto:a@example.com')],
      ['a phone link', click('tel:+15555550100')],
      ['a non-primary click', click('https://example.com', { button: 1 })],
      ['a modified click (a hardware keyboard on iPad)', click('https://example.com', { modified: true })],
      ['an unparseable address', click('http://[::1')],
    ];
    for (const [given, link] of cases) {
      assert({ given, should: 'be left to the browser', actual: nativeLinkAction(link, ORIGIN), expected: { kind: 'ignore' } });
    }
  });

  test('target spelled differently', () => {
    assert({
      given: 'target="_BLANK"',
      should: 'count as a new tab',
      actual: nativeLinkAction(click('https://example.com', { target: '_BLANK' }), ORIGIN).kind,
      expected: 'external',
    });
  });
});
