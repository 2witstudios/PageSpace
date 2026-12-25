/** The Cookie Policy names every cookie PageSpace sets in a visitor's browser: a new one is added here and there. */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CONSENT_COOKIE_NAME } from '@pagespace/lib/consent/consent-core';
import { PREVIEW_COOKIE_NAME } from '@pagespace/lib/services/sandbox/preview/preview-grant';
import { CookiesDocument } from '../cookies/CookiesDocument';

const COOKIES = [
  'session',
  'ps_logged_in',
  'login_csrf',
  'csrf_token',
  '__Host-oauth_login_nonce_google',
  '__Host-oauth_login_nonce_apple',
  '__Host-oauth_login_nonce_google-one-tap',
  'ps_device_token',
  'ps_agent_account_oauth',
  PREVIEW_COOKIE_NAME,
  CONSENT_COOKIE_NAME,
  'theme',
  'imago-text-size',
  'imago-tier',
  'activeConversationId',
  'activeAgentId',
];

describe('the Cookie Policy', () => {
  const html = renderToStaticMarkup(<CookiesDocument embed={false} />);

  it.each(COOKIES)('lists %s with how long it lasts', (name) => {
    const item = [...html.matchAll(/<li>(.*?)<\/li>/g)].map((match) => match[1]).filter((text) => text.includes(`<code>${name}</code>`));
    expect(item.some((text) => /\d+ (minutes?|days|year)/.test(text))).toBe(true);
  });

  it('numbers its sections in order', () => {
    const numbers = [...html.matchAll(/<h2[^>]*>(\d+)\./g)].map((match) => Number(match[1]));
    expect(numbers).toEqual(numbers.map((_, index) => index + 1));
  });
});
