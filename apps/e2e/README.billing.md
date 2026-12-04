# Personal billing

The CI browser job runs `45-personal-billing.spec.ts` against Classic and Imago with the same Postgres database and same-origin proxy as the other browser specs.

For a local run, use the production app builds and proxy configuration from the `e2e` job in `.github/workflows/ci.yml`. Keep these settings in both the app and Playwright environments. Set `NEXT_PUBLIC_STRIPE_MODE` before building both apps.

```sh
export NEXT_PUBLIC_STRIPE_MODE=test
export STRIPE_SECRET_KEY=sk_test_pagespace_e2e
export STRIPE_TEST_API_PORT=4996
export STRIPE_WEBHOOK_SECRET=whsec_e2e_placeholder_not_a_real_secret
bun run --filter @pagespace/e2e test:e2e tests/45-personal-billing.spec.ts
```

Playwright serves a local Stripe API on the configured port and supplies a Stripe.js stand-in in Chromium. The suite runs the app's sign-in, CSRF, checkout, and signed webhook code against encrypted fixture accounts. It checks first-time customer creation, reuse after a billing address update, the Free-to-Pro transition, scheduling and reversing cancellation, and one grant after replaying a paid invoice. It also buys a fixed pack in Classic and a custom amount in Imago, verifying a cross-site return to the right app with the existing session and a single top-up after settlement. It uses synthetic credentials and never sends a payment to Stripe.

The Stripe event destination needs both `checkout.session.completed` and `checkout.session.async_payment_succeeded` to fund immediate and delayed payments. See [Stripe’s Checkout fulfillment guide](https://docs.stripe.com/checkout/fulfillment).
