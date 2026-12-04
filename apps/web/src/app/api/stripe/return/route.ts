import type { NextRequest } from 'next/server';
import { stripeReturnDestination } from '@pagespace/lib/billing/stripe-return';

export function GET(request: NextRequest) {
  const destination = stripeReturnDestination(request.nextUrl.searchParams);
  const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
  if (destination === null) {
    return new Response('Invalid billing return', { status: 400, headers });
  }

  // A redirect from Stripe can omit SameSite=Strict cookies. Render a public
  // same-origin document first so the next navigation can carry the session.
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${destination}"><title>Return to billing</title></head><body><a href="${destination}">Return to billing</a></body></html>`,
    { headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } },
  );
}
