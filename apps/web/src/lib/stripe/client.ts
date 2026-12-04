import Stripe from 'stripe';

/**
 * Centralized Stripe client instance.
 * Uses lazy initialization to avoid build-time errors when env vars aren't available.
 * All Stripe API calls should use this client to ensure consistent configuration.
 */

let _stripe: Stripe | null = null;

function getStripeClient(): Stripe {
  if (!_stripe) {
    const secretKey = process.env.STRIPE_SECRET_KEY!;
    const testPort = process.env.STRIPE_TEST_API_PORT;
    // The browser suite runs a production build against a loopback Stripe stand-in.
    if (testPort && (secretKey !== 'sk_test_pagespace_e2e' || !/^\d{1,5}$/.test(testPort)
      || Number(testPort) < 1 || Number(testPort) > 65535)) {
      throw new Error('Invalid Stripe E2E configuration');
    }
    _stripe = new Stripe(secretKey, {
      apiVersion: '2026-02-25.clover',
      ...(testPort ? {
        host: '127.0.0.1',
        port: Number(testPort),
        protocol: 'http' as const,
        maxNetworkRetries: 0,
      } : {}),
    });
  }
  return _stripe;
}

// Proxy defers initialization until first actual use at runtime
export const stripe: Stripe = new Proxy({} as Stripe, {
  get(_, prop) {
    return (getStripeClient() as unknown as Record<string | symbol, unknown>)[prop];
  },
});

export { Stripe };
