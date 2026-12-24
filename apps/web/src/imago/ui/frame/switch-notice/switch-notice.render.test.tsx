// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { renderSwitchNotice } from './switch-notice.render';
import { WHATS_NEW_URL, WHERE_DID_IT_GO_URL } from './switch-notice-model';

const html = renderToStaticMarkup(renderSwitchNotice({ onDismiss: () => {}, links: true }));
const doc = new DOMParser().parseFromString(html, 'text/html');

describe('renderSwitchNotice', () => {
  test('one card naming the change', () => {
    const card = doc.querySelector('[data-switch-notice]');
    assert({
      given: 'the card',
      should: 'be one labelled region titled for the new PageSpace',
      actual: [card?.tagName, card?.getAttribute('aria-labelledby') === card?.querySelector('h2')?.id, card?.querySelector('h2')?.textContent],
      expected: ['SECTION', true, 'Welcome to the new PageSpace'],
    });
  });

  test('the two links', () => {
    const links = [...doc.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('target'), a.getAttribute('rel')]);
    assert({
      given: 'the card',
      should: 'link the blog post and the Where did X go? page in a new tab',
      actual: links,
      expected: [
        ['What changed', WHATS_NEW_URL, '_blank', 'noopener noreferrer'],
        ['Where did X go?', WHERE_DID_IT_GO_URL, '_blank', 'noopener noreferrer'],
      ],
    });
  });

  test('dismiss', () => {
    const buttons = [...doc.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? b.textContent);
    assert({
      given: 'the card',
      should: 'offer Got it and a close button, both dismissing',
      actual: buttons,
      expected: ['Got it', 'Dismiss'],
    });
  });

  test('without links', () => {
    const bare = new DOMParser().parseFromString(renderToStaticMarkup(renderSwitchNotice({ onDismiss: () => {}, links: false })), 'text/html');
    assert({
      given: 'links: false (the native app)',
      should: 'drop the list of website links and keep the title and both dismiss buttons',
      actual: [bare.querySelectorAll('a, ul').length, bare.querySelector('h2')?.textContent, bare.querySelectorAll('button').length],
      expected: [0, 'Welcome to the new PageSpace', 2],
    });
  });
});
