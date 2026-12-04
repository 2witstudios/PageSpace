import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from '../route';

describe('Stripe return', () => {
  it.each([
    ['classic', 'credits', 'success', '/settings/usage?credits=success'],
    ['imago', 'credits', 'canceled', '/imago/account/usage?credits=canceled'],
    ['classic', 'plan', 'success', '/settings/plan?success=true'],
    ['imago', 'plan', 'success', '/imago/account/plan?success=true'],
  ])('returns %s %s %s through a same-origin document', async (surface, flow, result, destination) => {
    const url = new URL('https://app.example.invalid/api/stripe/return');
    url.search = new URLSearchParams({ surface, flow, result, payment_intent_client_secret: 'provider-fixture' }).toString();
    const response = GET(new NextRequest(url));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(html).toContain(`content="0;url=${destination}"`);
    expect(html).toContain(`href="${destination}"`);
    expect(html.includes('provider-fixture')).toBe(false);
  });

  it.each([
    '?surface=imago&flow=credits&result=https%3A%2F%2Fexample.invalid',
    '?surface=https%3A%2F%2Fexample.invalid&flow=credits&result=success',
    '?surface=classic&flow=%2F%2Fexample.invalid&result=success',
    '',
  ])('refuses an unrecognized return target', query => {
    const response = GET(new NextRequest(`https://app.example.invalid/api/stripe/return${query}`));
    expect(response.status).toBe(400);
    expect(response.headers.has('location')).toBe(false);
  });
});
