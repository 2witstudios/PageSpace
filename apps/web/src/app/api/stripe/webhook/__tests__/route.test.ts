import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Stripe from 'stripe';
import { stripeConfig } from '@/lib/stripe-config';

// Mock Stripe - use vi.hoisted to ensure mocks are available before vi.mock
const { mockStripeWebhooksConstructEvent, mockListLineItems, StripeError, mockGetPersonalTierFromPrice, mockSubscriptionsRetrieve } = vi.hoisted(() => {
  const StripeError = class extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'StripeError';
    }
  };
  return {
    mockStripeWebhooksConstructEvent: vi.fn(),
    mockListLineItems: vi.fn(),
    StripeError,
    mockGetPersonalTierFromPrice: vi.fn((priceId: string) => priceId === 'price_pro' ? 'pro' : 'free'),
    mockSubscriptionsRetrieve: vi.fn(),
  };
});

const mockAlertOperators = vi.hoisted(() => vi.fn());
vi.mock('@/lib/observability/operator-alert', () => ({ alertOperators: mockAlertOperators }));

vi.mock('@/lib/stripe', () => ({
  stripe: {
    invoices: { listLineItems: mockListLineItems },
    subscriptions: { retrieve: mockSubscriptionsRetrieve },
    webhooks: {
      constructEvent: mockStripeWebhooksConstructEvent,
    },
  },
  Stripe: {
    errors: { StripeError },
  },
  getPersonalTierFromPrice: mockGetPersonalTierFromPrice,
}));

// Mock database
const mockSelectWhere = vi.fn();
const mockSelectLimit = vi.fn();
const mockInsertValues = vi.fn();
const mockInsertOnConflictDoNothing = vi.fn();
const mockInsertReturning = vi.fn();
const mockTxInsertValues = vi.fn();
const mockTxInsertOnConflictDoUpdate = vi.fn().mockResolvedValue(undefined);
const mockUpdateSet = vi.fn();
const mockUpdateWhere = vi.fn();
const mockUpdateReturning = vi.fn();
const mockDeleteWhere = vi.fn();

vi.mock('@pagespace/db/db', () => {
  // Create a mock transaction function
  const mockTx = {
    // Locked reads (user, stored mirror row) find nothing stored; the plain read of the
    // person's rows sees what this transaction inserted.
    select: vi.fn(() => ({ from: () => ({ where: () => Object.assign(
      Promise.resolve(mockTxInsertValues.mock.calls.map(([row]) => row)),
      { for: async () => [] },
    ) }) })),
    insert: vi.fn(() => ({
      values: mockTxInsertValues.mockReturnValue({
        onConflictDoUpdate: mockTxInsertOnConflictDoUpdate,
      }),
    })),
    update: vi.fn(() => ({
      set: mockUpdateSet.mockReturnValue({
        where: mockUpdateWhere,
      }),
    })),
  };
  return {
    db: {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: mockSelectWhere.mockReturnValue({
            limit: mockSelectLimit,
          }),
        })),
      })),
      insert: vi.fn(() => ({
        values: mockInsertValues.mockReturnValue({
          onConflictDoNothing: mockInsertOnConflictDoNothing.mockReturnValue({
            returning: mockInsertReturning,
          }),
        }),
      })),
      update: vi.fn(() => ({
        set: mockUpdateSet.mockReturnValue({
          where: mockUpdateWhere,
        }),
      })),
      delete: vi.fn(() => ({
        where: mockDeleteWhere,
      })),
      transaction: vi.fn(async (callback: (tx: typeof mockTx) => Promise<unknown>) => callback(mockTx)),
    },
  };
});
vi.mock('@pagespace/db/operators', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  eq: vi.fn((field: unknown, value: unknown) => ({ field, value, type: 'eq' })),
  and: vi.fn((...conds: unknown[]) => ({ type: 'and', conds })),
  isNull: vi.fn((field: unknown) => ({ field, type: 'isNull' })),
  lte: vi.fn((field: unknown, value: unknown) => ({ field, value, type: 'lte' })),
}));
vi.mock('@pagespace/db/schema/auth', () => ({
  users: { accountType: 'users.accountType' },
}));
vi.mock('@pagespace/db/schema/subscriptions', () => ({
  subscriptions: {},
  stripeEvents: {},
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
      api: {
        error: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        debug: vi.fn(),
      },
      auth: {
        error: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
      },
    },

  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));

// The App Store half of the merged tier (lib billing/apple): Free unless a test says the
// user also holds an App Store plan.
const mockAppleEntitledTier = vi.hoisted(() => vi.fn(async () => 'free'));
vi.mock('@pagespace/lib/billing/apple/apple-entitlement', () => ({
  appleEntitledTier: mockAppleEntitledTier,
}));

// Mock the prepaid-credit funding shell. The route's unit tests must NOT load the real
// billing module — it opens a pg pool and drives a query chain the mock db can't satisfy,
// which would turn every funding-relevant event into a 500. Funding correctness lives in
// packages/lib/src/billing/__tests__/credit-funding.test.ts; here we only assert the wiring.
const mockApplyStripeFunding = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/lib/billing/credit-funding', () => ({
  applyStripeFunding: mockApplyStripeFunding,
}));

// The org fork (SEAT-7): org-handlers resolves whose event it is and handles an org's.
// It is tested against Postgres in org-webhook.integration.test.ts; here only the fork:
// an org's event (route fn → true) never reaches the personal path, a person's
// (→ false) takes it unchanged.
const { mockRouteOrgSubscriptionEvent, mockRouteOrgInvoicePaid, mockRouteOrgInvoicePaymentFailed, mockOrgForStripeCustomer } =
  vi.hoisted(() => ({
    mockRouteOrgSubscriptionEvent: vi.fn(),
    mockRouteOrgInvoicePaid: vi.fn(),
    mockRouteOrgInvoicePaymentFailed: vi.fn(),
    mockOrgForStripeCustomer: vi.fn(),
  }));
vi.mock('../org-handlers', () => ({
  routeOrgSubscriptionEvent: mockRouteOrgSubscriptionEvent,
  routeOrgInvoicePaid: mockRouteOrgInvoicePaid,
  routeOrgInvoicePaymentFailed: mockRouteOrgInvoicePaymentFailed,
  orgForStripeCustomer: mockOrgForStripeCustomer,
}));

// The receipt sender does its own I/O (Resend, optional Stripe payment-intent lookup)
// and is unit-tested in isolation at send-payment-receipt-email.test.ts; here we only
// assert the webhook calls it (or doesn't) with the right arguments.
const { mockSendSubscriptionReceiptEmail, mockSendTopupReceiptEmail } = vi.hoisted(() => ({
  mockSendSubscriptionReceiptEmail: vi.fn().mockResolvedValue(undefined),
  mockSendTopupReceiptEmail: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/billing/send-payment-receipt-email', () => ({
  sendSubscriptionReceiptEmail: mockSendSubscriptionReceiptEmail,
  sendTopupReceiptEmail: mockSendTopupReceiptEmail,
}));

// Import after mocks
import { POST } from '../route';
import { loggers } from '@pagespace/lib/logging/logger-config';

// Helper to create mock Stripe event
const mockStripeEvent = (type: string, data: unknown) => ({
  id: `evt_${Date.now()}`,
  type,
  data: {
    object: data,
  },
  api_version: '2025-08-27.basil',
  created: Math.floor(Date.now() / 1000),
  livemode: false,
  object: 'event',
  pending_webhooks: 0,
  request: null,
}) as Stripe.Event;

// Helper to create mock subscription
const mockSubscription = (overrides: Partial<{
  id: string;
  customer: string;
  status: string;
  priceAmount: number;
  priceId: string;
  cancelAtPeriodEnd: boolean;
}> = {}): Stripe.Subscription => ({
  id: overrides.id ?? 'sub_123',
  customer: overrides.customer ?? 'cus_123',
  status: (overrides.status ?? 'active') as Stripe.Subscription.Status,
  cancel_at_period_end: overrides.cancelAtPeriodEnd ?? false,
  items: {
    data: [{
      id: 'si_123',
      price: {
        id: overrides.priceId ?? 'price_pro',
        unit_amount: overrides.priceAmount ?? 1500, // Default: $15 Pro
      },
      current_period_start: Math.floor(Date.now() / 1000),
      current_period_end: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
    }],
    object: 'list',
    has_more: false,
    url: '/v1/subscription_items',
  },
  object: 'subscription',
  application: null,
  application_fee_percent: null,
  automatic_tax: { enabled: false, liability: null },
  billing_cycle_anchor: Math.floor(Date.now() / 1000),
  billing_cycle_anchor_config: null,
  billing_thresholds: null,
  cancel_at: null,
  canceled_at: null,
  cancellation_details: null,
  collection_method: 'charge_automatically',
  created: Math.floor(Date.now() / 1000),
  currency: 'usd',
  current_period_end: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
  current_period_start: Math.floor(Date.now() / 1000),
  days_until_due: null,
  default_payment_method: null,
  default_source: null,
  description: null,
  discount: null,
  discounts: [],
  ended_at: null,
  invoice_settings: { account_tax_ids: null, issuer: { type: 'self' } },
  latest_invoice: null,
  livemode: false,
  metadata: {},
  next_pending_invoice_item_invoice: null,
  on_behalf_of: null,
  pause_collection: null,
  payment_settings: null,
  pending_invoice_item_interval: null,
  pending_setup_intent: null,
  pending_update: null,
  schedule: null,
  start_date: Math.floor(Date.now() / 1000),
  test_clock: null,
  transfer_data: null,
  trial_end: null,
  trial_settings: null,
  trial_start: null,
} as unknown as Stripe.Subscription);

// Helper to create mock invoice
const mockInvoice = (overrides: Partial<{
  id: string;
  customer: string;
  amountPaid: number;
}> = {}): Stripe.Invoice => ({
  id: overrides.id ?? 'in_123',
  customer: overrides.customer ?? 'cus_123',
  amount_paid: overrides.amountPaid ?? 1500,
  object: 'invoice',
} as Stripe.Invoice);

// Helper to create mock checkout session
const mockCheckoutSession = (overrides: Partial<{
  id: string;
  mode: string;
  customer: string;
  customerEmail: string;
  metadata: Record<string, string>;
}> = {}): Stripe.Checkout.Session => ({
  id: overrides.id ?? 'cs_123',
  mode: (overrides.mode ?? 'subscription') as Stripe.Checkout.Session.Mode,
  customer: overrides.customer ?? 'cus_123',
  subscription: 'sub_123',
  customer_details: {
    email: overrides.customerEmail ?? 'test@example.com',
    name: null,
    address: null,
    phone: null,
    tax_exempt: 'none',
    tax_ids: null,
  },
  metadata: overrides.metadata ?? {},
  payment_status: 'paid',
  amount_total: Number(overrides.metadata?.packCents ?? 0),
  object: 'checkout.session',
} as Stripe.Checkout.Session);

// Helper to create mock user
const mockUser = (overrides: Partial<{
  id: string;
  stripeCustomerId: string;
  name: string;
  email: string;
}> = {}) => ({
  id: overrides.id ?? 'user_123',
  stripeCustomerId: overrides.stripeCustomerId ?? 'cus_123',
  name: overrides.name ?? 'Test User',
  email: overrides.email ?? 'test@example.com',
});

describe('POST /api/stripe/webhook', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: the customer is no org's, so the personal path owns every event.
    mockRouteOrgSubscriptionEvent.mockResolvedValue(false);
    mockRouteOrgInvoicePaid.mockResolvedValue(false);
    mockRouteOrgInvoicePaymentFailed.mockResolvedValue(false);
    mockOrgForStripeCustomer.mockResolvedValue(null);

    // Set required environment variable
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';

    // Setup default database responses
    mockSelectLimit.mockResolvedValue([mockUser()]);
    mockInsertValues.mockReturnValue({
      onConflictDoNothing: mockInsertOnConflictDoNothing.mockReturnValue({
        returning: mockInsertReturning,
      }),
    });
    // Default: the idempotency insert wins the race (fresh row) → event is processed.
    mockInsertReturning.mockResolvedValue([{ id: 'evt_test' }]);
    mockTxInsertValues.mockReturnValue({
      onConflictDoUpdate: mockTxInsertOnConflictDoUpdate,
    });
    // update().set().where() is awaited directly (completion/error marks) and also
    // chains .returning() on the reclaim takeover path.
    mockUpdateSet.mockReturnValue({ where: mockUpdateWhere });
    mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning });
    mockUpdateReturning.mockResolvedValue([{ id: 'evt_test' }]);
    mockDeleteWhere.mockResolvedValue(undefined);
    mockApplyStripeFunding.mockResolvedValue(undefined);
    // Unless a test says otherwise, Stripe holds exactly what the event carries.
    mockSubscriptionsRetrieve.mockImplementation(async () => mockStripeWebhooksConstructEvent.mock.results.at(-1)?.value.data.object);
  });

  describe('Signature Verification', () => {
    it('should return 400 when signature is missing', async () => {
      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: '{}',
        headers: {},
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Missing signature');
    });

    it('should return 400 when signature is invalid', async () => {
      mockStripeWebhooksConstructEvent.mockImplementation(() => {
        throw new Error('Invalid signature');
      });

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: '{}',
        headers: {
          'stripe-signature': 'invalid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Invalid signature');
    });
  });

  describe('Idempotency', () => {
    it('should return 200 for a true duplicate whose prior attempt finished', async () => {
      const event = mockStripeEvent('customer.subscription.created', mockSubscription());
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      // Conflict: onConflictDoNothing().returning() yields no row...
      mockInsertReturning.mockResolvedValueOnce([]);
      // ...and the existing row shows the prior attempt already finished (processedAt set).
      mockSelectLimit.mockResolvedValueOnce([{ processedAt: new Date('2026-06-09T00:00:00Z') }]);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.received).toBe(true);
    });

    it('MON-2 replaying the same invoice.paid event (stripe_events dedupe) grants once: the duplicate is acked without re-funding', async () => {
      const invoice = mockInvoice({ amountPaid: 1500 });
      const event = mockStripeEvent('invoice.paid', invoice);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);
      const post = () => POST(new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest);

      // First delivery: the marker insert wins → the grant is applied once.
      const first = await post();
      expect(first.status).toBe(200);
      expect(mockApplyStripeFunding).toHaveBeenCalledTimes(1);

      // Stripe replays the SAME event id: the marker conflicts and the prior attempt
      // finished → duplicate-ack. Funding must not run a second time.
      mockInsertReturning.mockResolvedValueOnce([]);
      mockSelectLimit.mockResolvedValueOnce([{ processedAt: new Date('2026-09-15T00:00:00Z') }]);
      const replay = await post();
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ received: true });
      expect(mockApplyStripeFunding).toHaveBeenCalledTimes(1);
    });

    it('should return 500 (retry) for a duplicate whose prior attempt is still in flight (within lease)', async () => {
      const event = mockStripeEvent('invoice.paid', mockInvoice());
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      // Redelivery raced an in-flight first attempt: conflict, processedAt null, claimed
      // just now (well within the lease) → genuinely in flight → retry, NOT a takeover.
      mockInsertReturning.mockResolvedValueOnce([]);
      mockSelectLimit.mockResolvedValueOnce([{ processedAt: null, createdAt: new Date() }]);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      // Must NOT ack — funding hasn't been applied yet. 500 forces Stripe to redeliver.
      expect(response.status).toBe(500);
      // The funding handler must not run on a retry signal, and we must not take over a live marker.
      expect(mockApplyStripeFunding).not.toHaveBeenCalled();
      expect(mockUpdateReturning).not.toHaveBeenCalled();
    });

    it('reclaims an abandoned marker (claim older than the lease) and reprocesses → 200', async () => {
      const event = mockStripeEvent('invoice.paid', mockInvoice());
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      // Conflict, processedAt still null, but claimed 20 minutes ago (worker died mid-flight).
      mockInsertReturning.mockResolvedValueOnce([]);
      const staleClaim = new Date(Date.now() - 20 * 60 * 1000);
      mockSelectLimit.mockResolvedValueOnce([{ processedAt: null, createdAt: staleClaim }]);
      // Atomic takeover UPDATE wins (one row re-leased).
      mockUpdateReturning.mockResolvedValueOnce([{ id: event.id }]);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      // Takeover happened and the funding handler ran on reprocess.
      expect(mockUpdateReturning).toHaveBeenCalled();
      expect(mockApplyStripeFunding).toHaveBeenCalled();
    });

    it('returns 500 (retry) when the takeover loses the race to another delivery', async () => {
      const event = mockStripeEvent('invoice.paid', mockInvoice());
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      mockInsertReturning.mockResolvedValueOnce([]);
      const staleClaim = new Date(Date.now() - 20 * 60 * 1000);
      mockSelectLimit.mockResolvedValueOnce([{ processedAt: null, createdAt: staleClaim }]);
      // Another concurrent delivery already re-leased the marker → our guarded UPDATE matches 0 rows.
      mockUpdateReturning.mockResolvedValueOnce([]);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(500);
      expect(mockApplyStripeFunding).not.toHaveBeenCalled();
    });

    it('should return 500 (retry) on a transient insert DB error — never silently ack', async () => {
      const event = mockStripeEvent('invoice.paid', mockInvoice());
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      // A pool timeout / dropped connection must NOT be treated as "already processed".
      mockInsertReturning.mockRejectedValueOnce(new Error('pool timeout'));

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(500);
      expect(mockApplyStripeFunding).not.toHaveBeenCalled();
    });
  });

  describe('Subscription Events', () => {
    it('should handle subscription.created and update tier to pro', async () => {
      const subscription = mockSubscription({ priceAmount: 1500 }); // $15 = Pro
      const event = mockStripeEvent('customer.subscription.created', subscription);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.received).toBe(true);
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({
          subscriptionTier: 'pro',
        })
      );
    });

    it('a failed personal subscription transaction clears its claim for Stripe redelivery', async () => {
      const event = mockStripeEvent('customer.subscription.updated', mockSubscription());
      mockStripeWebhooksConstructEvent.mockReturnValue(event);
      mockTxInsertOnConflictDoUpdate.mockRejectedValueOnce(new Error('deadlock detected'));
      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST', body: JSON.stringify(event), headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;
      expect((await POST(request)).status).toBe(500);
      expect(mockDeleteWhere).toHaveBeenCalledWith(expect.objectContaining({ value: event.id }));
    });

    it('given the claim cannot be released after a failure, should leave it unprocessed so its lease lets a redelivery in', async () => {
      const event = mockStripeEvent('customer.subscription.updated', mockSubscription());
      mockStripeWebhooksConstructEvent.mockReturnValue(event);
      mockSubscriptionsRetrieve.mockRejectedValueOnce(new Error('Stripe unavailable'));
      mockDeleteWhere.mockRejectedValueOnce(new Error('connection dropped'));
      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST', body: JSON.stringify(event), headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;
      expect((await POST(request)).status).toBe(500);
      expect(mockUpdateSet).toHaveBeenCalledWith({ error: 'Stripe unavailable' });
      expect(mockUpdateSet).not.toHaveBeenCalledWith(expect.objectContaining({ processedAt: expect.anything() }));
      expect(mockTxInsertValues).not.toHaveBeenCalled();
    });

    it('SEAT-2 (partial) a retired personal Business subscription cannot retain paid entitlement', async () => {
      const subscription = mockSubscription({ priceAmount: 10000, priceId: 'price_retired_business' });
      const event = mockStripeEvent('customer.subscription.updated', subscription);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.received).toBe(true);
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({
          subscriptionTier: 'free',
        })
      );
    });

    it('should set gifted=true when subscription has gift_subscription metadata', async () => {
      const subscription = {
        ...mockSubscription({ priceAmount: 1500 }),
        metadata: { type: 'gift_subscription', giftedBy: 'admin_123', reason: 'Test gift' },
      };
      const event = mockStripeEvent('customer.subscription.created', subscription);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      await POST(request);

      expect(mockTxInsertValues).toHaveBeenCalledWith(
        expect.objectContaining({ gifted: true })
      );
    });

    it('should set gifted=false for regular (non-gift) subscriptions', async () => {
      const subscription = mockSubscription({ priceAmount: 1500 });
      const event = mockStripeEvent('customer.subscription.created', subscription);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      await POST(request);

      expect(mockTxInsertValues).toHaveBeenCalledWith(
        expect.objectContaining({ gifted: false })
      );
    });

    it('should handle subscription.deleted and downgrade to free', async () => {
      const subscription = mockSubscription({ status: 'canceled' });
      const event = mockStripeEvent('customer.subscription.deleted', subscription);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.received).toBe(true);
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({
          subscriptionTier: 'free',
        })
      );
    });

    it('given the user also holds an App Store Pro plan, a Stripe deletion leaves them on Pro', async () => {
      mockAppleEntitledTier.mockResolvedValueOnce('pro');
      const subscription = mockSubscription({ status: 'canceled' });
      const event = mockStripeEvent('customer.subscription.deleted', subscription);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      expect(response.status).toBe(200);
      expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ subscriptionTier: 'pro' }));
      expect(mockUpdateSet).not.toHaveBeenCalledWith(expect.objectContaining({ subscriptionTier: 'free' }));
    });

    it('given the user also holds an App Store Pro plan, an inactive Stripe subscription does not demote them', async () => {
      mockAppleEntitledTier.mockResolvedValueOnce('pro');
      const subscription = mockSubscription({ status: 'past_due' });
      const event = mockStripeEvent('customer.subscription.updated', subscription);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      expect(response.status).toBe(200);
      expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ subscriptionTier: 'pro' }));
    });

    it('should skip and return 200 when user not found for subscription (warning only)', async () => {
      mockSelectLimit.mockResolvedValue([]); // No user found

      const subscription = mockSubscription();
      const event = mockStripeEvent('customer.subscription.created', subscription);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      // Now returns 200 with warning - doesn't fail webhook
      expect(response.status).toBe(200);
      expect(body.received).toBe(true);
    });
  });

  describe('Tier Detection from Price Identity', () => {
    it.each(['unknown_extra', 'duplicate_pro', 'truncated'])('SEAT-2 (partial) personal subscription rejects ambiguous items (%s)', async (shape) => {
      const subscription = mockSubscription({ priceId: 'price_pro' });
      if (shape === 'truncated') subscription.items.has_more = true;
      else subscription.items.data.push({ ...subscription.items.data[0], id: 'si_extra',
        price: { ...subscription.items.data[0].price, id: shape === 'unknown_extra' ? 'price_unknown' : 'price_pro' },
      });
      const event = mockStripeEvent('customer.subscription.updated', subscription);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);
      const response = await POST(new Request('https://example.com/api/stripe/webhook', {
        method: 'POST', body: JSON.stringify(event), headers: { 'stripe-signature': 'valid_signature' },
      }) as import('next/server').NextRequest);
      expect(response.status).toBe(200);
      expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ subscriptionTier: 'free' }));
      expect(mockTxInsertOnConflictDoUpdate).toHaveBeenCalledWith(expect.objectContaining({
        set: expect.objectContaining({ stripePriceId: '' }),
      }));
    });

    describe('storage add-on mirror', () => {
      beforeEach(() => { stripeConfig.storageAddonPriceId = 'price_storage'; });
      afterEach(() => { stripeConfig.storageAddonPriceId = ''; });

      const withStorage = (quantity: number) => {
        const subscription = mockSubscription({ priceId: 'price_pro' });
        const [plan] = subscription.items.data;
        subscription.items.data.push({ ...plan, id: 'si_storage', price: { ...plan.price, id: 'price_storage' }, quantity });
        return subscription;
      };
      const deliver = async (subscription: Stripe.Subscription) => {
        const event = mockStripeEvent('customer.subscription.updated', subscription);
        mockStripeWebhooksConstructEvent.mockReturnValue(event);
        return POST(new Request('https://example.com/api/stripe/webhook', {
          method: 'POST', body: JSON.stringify(event), headers: { 'stripe-signature': 'valid_signature' },
        }) as import('next/server').NextRequest);
      };

      it('given a stale snapshot without the storage item, should mirror the item Stripe holds now instead of erasing it', async () => {
        mockSubscriptionsRetrieve.mockResolvedValueOnce(withStorage(2));
        expect((await deliver(mockSubscription({ priceId: 'price_pro' }))).status).toBe(200);
        expect(mockSubscriptionsRetrieve).toHaveBeenCalledWith('sub_123', {}, { timeout: 4_000, maxNetworkRetries: 0 });
        expect(mockTxInsertOnConflictDoUpdate).toHaveBeenCalledWith(expect.objectContaining({
          set: expect.objectContaining({ stripePriceId: 'price_pro', stripeStorageItemId: 'si_storage', storageBlocks: 2 }),
        }));
        expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ subscriptionTier: 'pro' }));
      });

      it('given a stale snapshot with a storage item Stripe no longer holds, should mirror none', async () => {
        mockSubscriptionsRetrieve.mockResolvedValueOnce(mockSubscription({ priceId: 'price_pro' }));
        expect((await deliver(withStorage(2))).status).toBe(200);
        expect(mockTxInsertOnConflictDoUpdate).toHaveBeenCalledWith(expect.objectContaining({
          set: expect.objectContaining({ stripePriceId: 'price_pro', stripeStorageItemId: null, storageBlocks: 0 }),
        }));
      });
    });

    const tierPriceTests = [
      { priceId: 'price_pro', priceAmount: 1500, expectedTier: 'pro', description: 'configured Pro' },
      { priceId: 'price_pro', priceAmount: 999, expectedTier: 'pro', description: 'configured Pro with a different amount' },
      ...[1500, 2999, 5000, 10000, 19999].map(priceAmount => ({
        priceId: 'price_unknown', priceAmount, expectedTier: 'free', description: 'unknown identity at ' + priceAmount,
      })),
    ];

    for (const { priceId, priceAmount, expectedTier, description } of tierPriceTests) {
      it(`should detect ${description}`, async () => {
        const subscription = mockSubscription({ priceId, priceAmount });
        const event = mockStripeEvent('customer.subscription.created', subscription);
        mockStripeWebhooksConstructEvent.mockReturnValue(event);

        const request = new Request('https://example.com/api/stripe/webhook', {
          method: 'POST',
          body: JSON.stringify(event),
          headers: {
            'stripe-signature': 'valid_signature',
          },
        }) as unknown as import('next/server').NextRequest;

        const response = await POST(request);

        expect(response.status).toBe(200);
        expect(mockUpdateSet).toHaveBeenCalledWith(
          expect.objectContaining({
            subscriptionTier: expectedTier,
          })
        );
        expect(mockTxInsertOnConflictDoUpdate).toHaveBeenCalledWith(expect.objectContaining({
          set: expect.objectContaining({ stripePriceId: priceId }),
        }));
      });
    }

    it('should set tier to free when subscription not active', async () => {
      const subscription = mockSubscription({ status: 'past_due', priceAmount: 5000 });
      const event = mockStripeEvent('customer.subscription.updated', subscription);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({
          subscriptionTier: 'free',
        })
      );
    });

    it('should allow trialing subscriptions to have paid tier', async () => {
      const subscription = mockSubscription({ status: 'trialing', priceAmount: 5000 });
      const event = mockStripeEvent('customer.subscription.created', subscription);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({
          subscriptionTier: 'pro',
        })
      );
    });
  });

  describe('Invoice Events', () => {
    it('should handle invoice.payment_failed without error', async () => {
      const invoice = mockInvoice();
      const event = mockStripeEvent('invoice.payment_failed', invoice);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.received).toBe(true);
    });

    it('should handle invoice.payment_failed when user not found (warning only)', async () => {
      mockSelectLimit.mockResolvedValue([]); // No user found

      const invoice = mockInvoice();
      const event = mockStripeEvent('invoice.payment_failed', invoice);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      // Payment failed handler doesn't throw, just logs warning
      expect(response.status).toBe(200);
      expect(body.received).toBe(true);
    });

    it('should handle invoice.paid successfully', async () => {
      const invoice = mockInvoice({ amountPaid: 5000 });
      const event = mockStripeEvent('invoice.paid', invoice);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.received).toBe(true);
    });

    it('MON-2 a price-less invoice explicitly has no paid entitlement rather than reusing the cached tier', async () => {
      const event = mockStripeEvent('invoice.paid', mockInvoice({ amountPaid: 1500 }));
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(mockApplyStripeFunding).toHaveBeenCalledTimes(1);
      expect(mockApplyStripeFunding).toHaveBeenCalledWith(event, { tier: 'free' });
    });

    it('MON-2 an unknown invoice price cannot reuse the stored paid tier', async () => {
      const invoice = {
        ...mockInvoice({ amountPaid: 1500 }),
        lines: { data: [{ pricing: { price_details: { price: 'price_unknown' }, unit_amount_decimal: '1500' } }] },
      } as Stripe.Invoice;
      const event = mockStripeEvent('invoice.paid', invoice);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);
      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST', body: JSON.stringify(event), headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      expect((await POST(request)).status).toBe(200);
      expect(mockApplyStripeFunding).toHaveBeenCalledWith(event, { tier: 'free' });
    });

    it.each([false, true])('MON-2 (partial) configured subscription price resolves regardless of proration order (%s)', async (reverse) => {
      const lines = ['price_retired', stripeConfig.priceIds.pro].map((price) => ({
        amount: price === 'price_retired' ? -500 : 1500,
        parent: { subscription_item_details: { subscription_item: 'si_personal' } },
        pricing: { price_details: { price } },
      }));
      if (reverse) lines.reverse();
      const invoice = { ...mockInvoice({ amountPaid: 1000 }), lines: { data: lines } } as Stripe.Invoice;
      const event = mockStripeEvent('invoice.paid', invoice);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);
      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST', body: JSON.stringify(event), headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;
      expect((await POST(request)).status).toBe(200);
      expect(mockApplyStripeFunding).toHaveBeenCalledWith(event, { tier: 'pro' });
    });

    it.each([false, true])('loads all invoice lines before funding (org: %s)', async (org) => {
      const firstLine = { id: 'il_pending', pricing: { price_details: { price: 'price_unknown' } } };
      const proLine = {
        id: 'il_pro', period: { start: 1700000000, end: 1702592000 },
        parent: { subscription_item_details: { subscription_item: 'si_personal' } },
        pricing: { price_details: { price: stripeConfig.priceIds.pro } },
      };
      const invoice = { ...mockInvoice({ amountPaid: 1500 }), lines: { data: [firstLine], has_more: true } };
      const event = mockStripeEvent('invoice.paid', invoice);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);
      mockRouteOrgInvoicePaid.mockResolvedValueOnce(org);
      mockListLineItems.mockImplementationOnce(async function* () {
        yield firstLine;
        yield proLine;
      });
      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST', body: JSON.stringify(event), headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;
      expect((await POST(request)).status).toBe(200);
      const completeInvoice = { ...invoice, lines: { data: [firstLine, proLine], has_more: false } };
      expect(mockListLineItems).toHaveBeenCalledWith(invoice.id, { limit: 100 });
      expect(mockRouteOrgInvoicePaid).toHaveBeenCalledWith(completeInvoice, event.id);
      if (org) expect(mockApplyStripeFunding).not.toHaveBeenCalled();
      else expect(mockApplyStripeFunding).toHaveBeenCalledWith(
        { ...event, data: { ...event.data, object: completeInvoice } }, { tier: 'pro' },
      );
      expect(invoice.lines.data).toEqual([firstLine]);
    });

    it('releases the event claim when a later invoice-line page fails', async () => {
      const invoice = { ...mockInvoice(), lines: { data: [], has_more: true } };
      const event = mockStripeEvent('invoice.paid', invoice);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);
      mockListLineItems.mockImplementationOnce(async function* () {
        yield { id: 'il_first' };
        throw new Error('Stripe unavailable');
      });
      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST', body: JSON.stringify(event), headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;
      expect((await POST(request)).status).toBe(500);
      expect(mockRouteOrgInvoicePaid).not.toHaveBeenCalled();
      expect(mockApplyStripeFunding).not.toHaveBeenCalled();
      expect(mockDeleteWhere).toHaveBeenCalled();
    });

    it('MON-3 (partial) SEAT-7 (partial) an org customer invoice.paid goes to the org fork and never reaches the personal funding path', async () => {
      mockRouteOrgInvoicePaid.mockResolvedValueOnce(true);
      const invoice = mockInvoice({ amountPaid: 8000 });
      const event = mockStripeEvent('invoice.paid', invoice);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(mockRouteOrgInvoicePaid).toHaveBeenCalledTimes(1);
      expect(mockRouteOrgInvoicePaid).toHaveBeenCalledWith(invoice, event.id);
      expect(mockApplyStripeFunding).not.toHaveBeenCalled();
      expect(mockSendSubscriptionReceiptEmail).not.toHaveBeenCalled();
    });

    it('SEAT-7 (partial) a personal customer invoice.paid asks the org fork first, then funds the personal wallet', async () => {
      const event = mockStripeEvent('invoice.paid', mockInvoice({ amountPaid: 1500 }));
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(mockRouteOrgInvoicePaid).toHaveBeenCalledTimes(1);
      expect(mockApplyStripeFunding).toHaveBeenCalledTimes(1);
    });

    it('returns 500 (retryable) when the org fork throws on invoice.paid, and clears the claim so Stripe redelivers', async () => {
      mockRouteOrgInvoicePaid.mockRejectedValueOnce(new Error('db boom'));
      const event = mockStripeEvent('invoice.paid', mockInvoice());
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(500);
      expect(mockApplyStripeFunding).not.toHaveBeenCalled();
      expect(mockDeleteWhere).toHaveBeenCalled();
    });

    it('returns 500 (retryable) when funding throws on invoice.paid', async () => {
      mockApplyStripeFunding.mockRejectedValueOnce(new Error('db boom'));
      const event = mockStripeEvent('invoice.paid', mockInvoice());
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      // withFundingRetry rethrows so the route 500s and Stripe redelivers.
      expect(response.status).toBe(500);
    });

    it('sends a payment receipt on invoice.paid', async () => {
      const invoice = mockInvoice({ amountPaid: 1500 });
      const event = mockStripeEvent('invoice.paid', invoice);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(mockSendSubscriptionReceiptEmail).toHaveBeenCalledTimes(1);
      expect(mockSendSubscriptionReceiptEmail).toHaveBeenCalledWith({
        invoice,
        email: 'test@example.com',
        userName: 'Test User',
        eventId: event.id,
      });
    });

    it('does not send a receipt for a $0 invoice (proration/trial)', async () => {
      const event = mockStripeEvent('invoice.paid', mockInvoice({ amountPaid: 0 }));
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(mockSendSubscriptionReceiptEmail).not.toHaveBeenCalled();
    });

    it('does not send a receipt when no user is found for the customer', async () => {
      mockSelectLimit.mockResolvedValue([]);
      const event = mockStripeEvent('invoice.paid', mockInvoice({ amountPaid: 1500 }));
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(mockSendSubscriptionReceiptEmail).not.toHaveBeenCalled();
    });

    it('still acks 200 (funding already committed) when the refilled-user lookup for the receipt throws', async () => {
      // First select is handleInvoicePaid's own user lookup (inside withFundingRetry);
      // second is the post-funding refilled-user lookup that feeds the receipt send.
      mockSelectLimit
        .mockResolvedValueOnce([mockUser()])
        .mockRejectedValueOnce(new Error('pool timeout'));
      const event = mockStripeEvent('invoice.paid', mockInvoice({ amountPaid: 1500 }));
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      // A failure in the post-commit receipt lookup must NOT escape to the outer
      // catch: that would mark the event processedAt/error and make a Stripe
      // redelivery classify as duplicate-ack, permanently skipping the receipt even
      // though funding already succeeded.
      expect(response.status).toBe(200);
      expect(mockSendSubscriptionReceiptEmail).not.toHaveBeenCalled();
      expect(loggers.api.warn).toHaveBeenCalledWith(
        'Could not look up refilled user for subscription receipt',
        expect.objectContaining({ eventId: event.id }),
      );
    });
  });

  describe('Checkout Session Events', () => {
    it('should handle checkout.session.completed and link customer', async () => {
      const session = mockCheckoutSession({
        mode: 'subscription',
        customer: 'cus_new123',
        customerEmail: 'test@example.com',
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.received).toBe(true);
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({
          stripeCustomerId: 'cus_new123',
        })
      );
    });

    it('given a customer email under the agent reserved domain, should not link the customer to any user', async () => {
      const session = mockCheckoutSession({
        mode: 'subscription',
        customer: 'cus_agent',
        customerEmail: 'agent-x@agents.pagespace.invalid',
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const response = await POST(new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest);

      expect(response.status).toBe(200);
      expect(mockUpdateSet).not.toHaveBeenCalledWith(expect.objectContaining({ stripeCustomerId: 'cus_agent' }));
    });

    it('given a customer email, should link only a HUMAN account with that email (never an agent row)', async () => {
      const session = mockCheckoutSession({
        mode: 'subscription',
        customer: 'cus_new123',
        customerEmail: 'test@example.com',
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      await POST(new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest);

      const linkIndex = mockUpdateSet.mock.calls.findIndex((c) => (c[0] as { stripeCustomerId?: string }).stripeCustomerId === 'cus_new123');
      expect(linkIndex).toBeGreaterThanOrEqual(0);
      // Structural match only: in CI userEmailMatch is lib dist and returns a real
      // (circular) drizzle SQL, so the WHERE must never be serialized.
      expect(mockUpdateWhere.mock.calls[linkIndex][0]).toEqual(expect.objectContaining({
        type: 'and',
        conds: expect.arrayContaining([{ field: 'users.accountType', value: 'human', type: 'eq' }]),
      }));
    });

    it('masks customer email in "Linked Stripe customer to user" log', async () => {
      const session = mockCheckoutSession({
        mode: 'subscription',
        customer: 'cus_new123',
        customerEmail: 'jane@example.com',
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      await POST(request);

      const call = vi.mocked(loggers.api.info).mock.calls.find(
        c => c[0] === 'Linked Stripe customer to user'
      );
      expect(call).toBeDefined();
      const meta = call?.[1] as { email?: string };
      expect(meta.email).toBe('ja***@example.com');
    });

    it('should skip non-subscription checkout sessions', async () => {
      const session = mockCheckoutSession({ mode: 'payment' });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.received).toBe(true);
      // Should not try to update stripeCustomerId
      expect(mockUpdateSet).not.toHaveBeenCalledWith(
        expect.objectContaining({
          stripeCustomerId: 'cus_123',
        })
      );
    });

    it('routes checkout.session.completed through credit funding (top-up bucket)', async () => {
      const session = mockCheckoutSession({
        mode: 'payment',
        metadata: { kind: 'credit_pack', packCents: '2500', userId: 'user_123' },
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(mockApplyStripeFunding).toHaveBeenCalledTimes(1);
      expect(mockApplyStripeFunding).toHaveBeenCalledWith(event);
    });

    it('MON-4/UI-12 sends a payment receipt on a credit-pack checkout, resolving the pack label as a credit count', async () => {
      mockApplyStripeFunding.mockResolvedValueOnce({ userId: 'user_123' });
      const session = mockCheckoutSession({
        mode: 'payment',
        customerEmail: 'buyer@example.com',
        metadata: { kind: 'credit_pack', packId: 'pack_25', packCents: '2500', userId: 'user_123' },
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(mockSendTopupReceiptEmail).toHaveBeenCalledTimes(1);
      expect(mockSendTopupReceiptEmail).toHaveBeenCalledWith({
        session,
        // MON-4: pack_25 is 250 credits; the label is a credit count, never a dollar figure (UI-12).
        packLabel: '250 credits',
        email: 'buyer@example.com',
        userName: 'Test User',
      });
    });

    it('attempts one receipt when different events settle the same Checkout session', async () => {
      const session = mockCheckoutSession({
        mode: 'payment',
        metadata: { kind: 'credit_pack', packCents: '2500', userId: 'user_123' },
      });
      mockApplyStripeFunding.mockResolvedValueOnce({ userId: 'user_123' }).mockResolvedValueOnce(undefined);
      for (const [type, id] of [
        ['checkout.session.completed', 'evt_first'],
        ['checkout.session.async_payment_succeeded', 'evt_second'],
      ]) {
        mockStripeWebhooksConstructEvent.mockReturnValue({ ...mockStripeEvent(type, session), id });
        const response = await POST(new Request('https://example.com/api/stripe/webhook', {
          method: 'POST', headers: { 'stripe-signature': 'valid_signature' }, body: '{}',
        }) as unknown as import('next/server').NextRequest);
        expect(response.status).toBe(200);
      }
      expect(mockSendTopupReceiptEmail).toHaveBeenCalledTimes(1);
    });

    it('can recover an async payment previously acknowledged by the outgoing handler', async () => {
      const session = mockCheckoutSession({
        mode: 'payment',
        metadata: { kind: 'credit_pack', packCents: '2500', userId: 'user_123' },
      });
      const event = mockStripeEvent('checkout.session.async_payment_succeeded', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);
      mockInsertReturning.mockResolvedValueOnce([]);
      mockSelectLimit.mockResolvedValueOnce([{ processedAt: new Date() }]);
      mockApplyStripeFunding.mockResolvedValueOnce({ userId: 'user_123' });

      const response = await POST(new Request('https://example.com/api/stripe/webhook', {
        method: 'POST', headers: { 'stripe-signature': 'valid_signature' }, body: '{}',
      }) as unknown as import('next/server').NextRequest);

      expect(response.status).toBe(200);
      expect(mockApplyStripeFunding).toHaveBeenCalledWith(event);
      expect(mockSendTopupReceiptEmail).toHaveBeenCalledTimes(1);
      expect(mockDeleteWhere).not.toHaveBeenCalled();
    });

    it('falls back to a generic pack label for an unresolvable/custom packId', async () => {
      mockApplyStripeFunding.mockResolvedValueOnce({ userId: 'user_123' });
      const session = mockCheckoutSession({
        mode: 'payment',
        metadata: { kind: 'credit_pack', packId: 'custom', packCents: '1234', userId: 'user_123' },
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      await POST(request);

      expect(mockSendTopupReceiptEmail).toHaveBeenCalledWith(
        expect.objectContaining({ packLabel: 'Credit top-up' }),
      );
    });

    it('does not send a receipt for a subscription-mode checkout session', async () => {
      const session = mockCheckoutSession({ mode: 'subscription' });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      await POST(request);

      expect(mockSendTopupReceiptEmail).not.toHaveBeenCalled();
    });

    it('does not send a receipt when the checkout session has no buyer email', async () => {
      const session = mockCheckoutSession({
        mode: 'payment',
        metadata: { kind: 'credit_pack', packCents: '2500', userId: 'user_123' },
      });
      (session as { customer_details: unknown }).customer_details = null;
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(mockSendTopupReceiptEmail).not.toHaveBeenCalled();
    });

    it('still acks 200 (funding already committed) when the buyer lookup for the receipt throws', async () => {
      mockSelectLimit.mockRejectedValueOnce(new Error('pool timeout'));
      mockApplyStripeFunding.mockResolvedValueOnce({ userId: 'user_123' });
      const session = mockCheckoutSession({
        mode: 'payment',
        customerEmail: 'buyer@example.com',
        metadata: { kind: 'credit_pack', packId: 'pack_25', packCents: '2500', userId: 'user_123' },
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      // Same protection as the invoice.paid path: a failure in the post-commit
      // buyer lookup must not escape to the outer catch and mark the event
      // processed-with-error, or a Stripe redelivery would permanently skip the
      // receipt (duplicate-ack) even though funding already succeeded.
      expect(response.status).toBe(200);
      expect(mockSendTopupReceiptEmail).not.toHaveBeenCalled();
      expect(loggers.api.warn).toHaveBeenCalledWith('Could not look up buyer for top-up receipt');
    });
  });

  describe('Unhandled Events', () => {
    it('should return 200 for unhandled event types', async () => {
      const event = mockStripeEvent('payment_intent.created', { id: 'pi_123' });
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.received).toBe(true);
    });
  });

  describe('Control-Plane Provisioning Bridge', () => {
    const originalFetch = global.fetch;

    const payment = { slug: 'acme', stripeCustomerId: 'cus_new123', stripeSubscriptionId: 'sub_123' };

    beforeEach(() => {
      mockAlertOperators.mockReset();
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 202,
        json: async () => ({ slug: 'acme', status: 'provisioning' }),
      });
      process.env.CONTROL_PLANE_URL = 'http://control-plane:4000';
      process.env.CONTROL_PLANE_API_KEY = 'test-api-key';
    });

    afterEach(() => {
      global.fetch = originalFetch;
      delete process.env.CONTROL_PLANE_URL;
      delete process.env.CONTROL_PLANE_API_KEY;
    });

    it('should call control-plane to provision tenant when metadata.slug is present', async () => {
      const session = mockCheckoutSession({
        mode: 'subscription',
        customer: 'cus_new123',
        customerEmail: 'admin@acme.com',
        metadata: { slug: 'acme', tier: 'business' },
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(global.fetch).toHaveBeenCalledWith(
        'http://control-plane:4000/api/tenants',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
            'X-API-Key': 'test-api-key',
          }),
          body: JSON.stringify({
            slug: 'acme',
            name: 'acme',
            ownerEmail: 'admin@acme.com',
            tier: 'business',
            stripeCustomerId: 'cus_new123',
            stripeSubscriptionId: 'sub_123',
          }),
        }),
      );
    });

    it('forwards a business checkout to control-plane as business (the #2148 bridge, now without a founder remap)', async () => {
      const session = mockCheckoutSession({
        mode: 'subscription',
        customer: 'cus_new123',
        customerEmail: 'admin@acme.com',
        metadata: { slug: 'acme', tier: 'business' },
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(global.fetch).toHaveBeenCalledWith(
        'http://control-plane:4000/api/tenants',
        expect.objectContaining({
          body: JSON.stringify({
            slug: 'acme',
            name: 'acme',
            ownerEmail: 'admin@acme.com',
            tier: 'business',
            stripeCustomerId: 'cus_new123',
            stripeSubscriptionId: 'sub_123',
          }),
        }),
      );
    });

    it('forwards a control-plane-only tier (enterprise) UNCHANGED — it is not part of the SaaS vocabulary and must not be coerced to pro', async () => {
      const session = mockCheckoutSession({
        mode: 'subscription',
        customer: 'cus_new123',
        customerEmail: 'admin@acme.com',
        metadata: { slug: 'acme', tier: 'enterprise' },
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(global.fetch).toHaveBeenCalledWith(
        'http://control-plane:4000/api/tenants',
        expect.objectContaining({
          body: JSON.stringify({
            slug: 'acme',
            name: 'acme',
            ownerEmail: 'admin@acme.com',
            tier: 'enterprise',
            stripeCustomerId: 'cus_new123',
            stripeSubscriptionId: 'sub_123',
          }),
        }),
      );
    });

    it('should not call control-plane when metadata.slug is absent', async () => {
      const session = mockCheckoutSession({
        mode: 'subscription',
        customer: 'cus_new123',
        customerEmail: 'test@example.com',
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('should alert the operators when CONTROL_PLANE_URL is not set', async () => {
      delete process.env.CONTROL_PLANE_URL;

      const session = mockCheckoutSession({
        mode: 'subscription',
        customer: 'cus_new123',
        customerEmail: 'admin@acme.com',
        metadata: { slug: 'acme', tier: 'business' },
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(mockAlertOperators).toHaveBeenCalledWith(expect.stringContaining('no control plane'), payment);
    });

    it('should alert and have Stripe send the event again when the control-plane call fails', async () => {
      (global.fetch as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error('Connection refused')
      );

      const session = mockCheckoutSession({
        mode: 'subscription',
        customer: 'cus_new123',
        customerEmail: 'admin@acme.com',
        metadata: { slug: 'acme', tier: 'business' },
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(500);
      expect(mockAlertOperators).toHaveBeenCalledWith(expect.stringContaining('could not reach'), payment);
    });

    it.each([[202, 200, 0], [200, 200, 0], [409, 200, 1], [500, 500, 1]])('given the control plane answers %i, should answer Stripe %i and alert %i time(s)', async (status, answer, alerts) => {
      (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: status < 300, status });
      const event = mockStripeEvent('checkout.session.completed', mockCheckoutSession({
        mode: 'subscription',
        customer: 'cus_new123',
        customerEmail: 'admin@acme.com',
        metadata: { slug: 'acme', tier: 'business' },
      }));
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const response = await POST(new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest);

      expect(response.status).toBe(answer);
      expect(mockAlertOperators).toHaveBeenCalledTimes(alerts);
    });

    it('should default tier to pro when metadata.tier is absent', async () => {
      const session = mockCheckoutSession({
        mode: 'subscription',
        customer: 'cus_new123',
        customerEmail: 'admin@acme.com',
        metadata: { slug: 'acme' },
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      await POST(request);

      expect(global.fetch).toHaveBeenCalledWith(
        'http://control-plane:4000/api/tenants',
        expect.objectContaining({
          body: JSON.stringify({
            slug: 'acme',
            name: 'acme',
            ownerEmail: 'admin@acme.com',
            tier: 'pro',
            stripeCustomerId: 'cus_new123',
            stripeSubscriptionId: 'sub_123',
          }),
        }),
      );
    });

    it('should still return 200 when the control plane refuses with a 4xx, which a retry would not change', async () => {
      (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({ error: 'Tenant slug "acme" already exists' }),
      });

      const session = mockCheckoutSession({
        mode: 'subscription',
        customer: 'cus_new123',
        customerEmail: 'admin@acme.com',
        metadata: { slug: 'acme', tier: 'business' },
      });
      const event = mockStripeEvent('checkout.session.completed', session);
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(global.fetch).toHaveBeenCalled();
    });
  });

  describe('Event Processing', () => {
    it('should mark event as processed successfully', async () => {
      const frozenDate = new Date('2025-01-15T12:00:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(frozenDate);

      try {
        const event = mockStripeEvent('invoice.paid', mockInvoice());
        mockStripeWebhooksConstructEvent.mockReturnValue(event);

        const request = new Request('https://example.com/api/stripe/webhook', {
          method: 'POST',
          body: JSON.stringify(event),
          headers: {
            'stripe-signature': 'valid_signature',
          },
        }) as unknown as import('next/server').NextRequest;

        await POST(request);

        // Should update stripeEvents with processedAt
        expect(mockUpdateSet).toHaveBeenCalledWith(
          expect.objectContaining({
            processedAt: frozenDate,
          })
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('should record event ID for idempotency', async () => {
      const event = mockStripeEvent('invoice.paid', mockInvoice());
      mockStripeWebhooksConstructEvent.mockReturnValue(event);

      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: {
          'stripe-signature': 'valid_signature',
        },
      }) as unknown as import('next/server').NextRequest;

      await POST(request);

      // createdAt (the claim-lease anchor) is written by the app clock, not the column's session-local default.
      expect(mockInsertValues).toHaveBeenCalledWith({
        id: event.id,
        type: event.type,
        createdAt: expect.any(Date),
      });
    });
  });

  describe('org fork: org events before the personal handlers', () => {
    const post = async (event: unknown) => {
      mockStripeWebhooksConstructEvent.mockReturnValue(event);
      const request = new Request('https://example.com/api/stripe/webhook', {
        method: 'POST',
        body: JSON.stringify(event),
        headers: { 'stripe-signature': 'valid_signature' },
      }) as unknown as import('next/server').NextRequest;
      return POST(request);
    };

    it("SEAT-7 (partial) an org's customer.subscription.updated is handled by the org fork and never writes a person's tier", async () => {
      mockRouteOrgSubscriptionEvent.mockResolvedValueOnce(true);
      const subscription = mockSubscription({ customer: 'cus_org' });
      const event = mockStripeEvent('customer.subscription.updated', subscription);
      const response = await post(event);
      expect(response.status).toBe(200);
      expect(mockRouteOrgSubscriptionEvent).toHaveBeenCalledWith(subscription, event.id);
      expect(mockTxInsertValues).not.toHaveBeenCalled();
      expect(mockUpdateSet).not.toHaveBeenCalledWith(expect.objectContaining({ subscriptionTier: expect.anything() }));
    });

    it("SEAT-7 (partial) SEAT-9 (partial) an org's customer.subscription.deleted never downgrades a person to free", async () => {
      mockRouteOrgSubscriptionEvent.mockResolvedValueOnce(true);
      const response = await post(mockStripeEvent('customer.subscription.deleted', mockSubscription({ customer: 'cus_org', status: 'canceled' })));
      expect(response.status).toBe(200);
      expect(mockUpdateSet).not.toHaveBeenCalledWith(expect.objectContaining({ subscriptionTier: 'free' }));
    });

    it("SEAT-7 (partial) a person's subscription event asks the org fork, then takes the personal path unchanged", async () => {
      const response = await post(mockStripeEvent('customer.subscription.updated', mockSubscription()));
      expect(response.status).toBe(200);
      expect(mockRouteOrgSubscriptionEvent).toHaveBeenCalledTimes(1);
      expect(mockTxInsertValues).toHaveBeenCalled();
    });

    it("SEAT-7 (partial) an org's invoice.payment_failed goes to the org fork, not the personal log path", async () => {
      mockRouteOrgInvoicePaymentFailed.mockResolvedValueOnce(true);
      const invoice = mockInvoice();
      const event = mockStripeEvent('invoice.payment_failed', invoice);
      const response = await post(event);
      expect(response.status).toBe(200);
      expect(mockRouteOrgInvoicePaymentFailed).toHaveBeenCalledWith(invoice, event.id);
      expect(mockSelectWhere).not.toHaveBeenCalled();
    });

    it('SEAT-7 (partial) a failure in the org fork (owner lookup included) is retryable: 500 and the claim is cleared', async () => {
      mockRouteOrgSubscriptionEvent.mockRejectedValueOnce(new Error('pool timeout'));
      const response = await post(mockStripeEvent('customer.subscription.updated', mockSubscription({ customer: 'cus_org' })));
      expect(response.status).toBe(500);
      expect(mockDeleteWhere).toHaveBeenCalled();
      expect(mockTxInsertValues).not.toHaveBeenCalled();
    });

    it("SEAT-1 (partial) checkout completed on an ORG's customer is never linked to the paying person", async () => {
      mockOrgForStripeCustomer.mockResolvedValueOnce('org_northwind');
      const session = mockCheckoutSession({ mode: 'subscription', customer: 'cus_org', customerEmail: 'jono@northwind.test' });
      const response = await post(mockStripeEvent('checkout.session.completed', session));
      expect(response.status).toBe(200);
      expect(mockUpdateSet).not.toHaveBeenCalledWith(expect.objectContaining({ stripeCustomerId: 'cus_org' }));
    });
  });
});
