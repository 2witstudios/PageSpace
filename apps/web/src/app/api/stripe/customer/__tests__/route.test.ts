import { encryptField } from '@pagespace/lib/encryption/field-crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextResponse } from 'next/server';
import type { SessionAuthResult, AuthError } from '@/lib/auth';

// Mock Stripe - use vi.hoisted to ensure mocks are available before vi.mock
const {
  mockStripeCustomersRetrieve,
  mockStripeCustomersCreate,
  mockStripeCustomersDel,
  StripeError,
} = vi.hoisted(() => {
  return {
    mockStripeCustomersRetrieve: vi.fn(),
    mockStripeCustomersCreate: vi.fn(),
    mockStripeCustomersDel: vi.fn(),
    StripeError: class extends Error {
      constructor(public code: string) { super('Stripe request failed'); }
    },
  };
});

vi.mock('@/lib/stripe', () => ({
  Stripe: { errors: { StripeError } },
  stripe: {
    customers: {
      retrieve: mockStripeCustomersRetrieve,
      create: mockStripeCustomersCreate,
      del: mockStripeCustomersDel,
    },
  },
}));

// Mock database
const mockSelectWhere = vi.fn();
const mockUpdateWhere = vi.fn();
const mockUpdateSet = vi.fn();

vi.mock('@pagespace/db/db', () => ({
  db: {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: mockSelectWhere,
        })),
      })),
      update: vi.fn(() => ({
        set: mockUpdateSet.mockReturnValue({
          where: mockUpdateWhere,
        }),
      })),
    },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((field: unknown, value: unknown) => ({ field, value, type: 'eq' })),
}));
vi.mock('@pagespace/db/schema/auth', () => ({
  users: {},
}));

// Mock auth
vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn(),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    api: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    security: { warn: vi.fn() },
  },

  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({
  audit: vi.fn(),
  auditRequest: vi.fn(),
}));

// Import after mocks
import { GET, POST } from '../route';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';

// Helper to create mock SessionAuthResult
const mockWebAuth = (userId: string): SessionAuthResult => ({
  userId,
  tokenVersion: 0,
  tokenType: 'session',
  sessionId: 'test-session-id',
  adminRoleVersion: 0,
  role: 'user',
});

// Helper to create mock AuthError
const mockAuthError = (status = 401): AuthError => ({
  error: NextResponse.json({ error: 'Unauthorized' }, { status }),
});

// Helper to create mock user
const mockUser = (overrides: Partial<{
  id: string;
  name: string | null;
  email: string;
  stripeCustomerId: string | null;
  accountType: 'human' | 'agent';
}> = {}) => ({
  id: overrides.id ?? 'user_123',
  accountType: overrides.accountType ?? 'human',
  name: 'name' in overrides ? overrides.name : 'Test User',
  email: overrides.email ?? 'test@example.com',
  stripeCustomerId: 'stripeCustomerId' in overrides ? overrides.stripeCustomerId : 'cus_123',
});

// Helper to create mock Stripe customer
const mockCustomer = (overrides: Partial<{
  id: string;
  deleted: boolean;
  email: string | null;
  name: string | null;
  address: object | null;
  defaultPaymentMethod: string | null;
}> = {}) => ({
  id: overrides.id ?? 'cus_123',
  deleted: overrides.deleted ?? false,
  email: 'email' in overrides ? overrides.email : 'test@example.com',
  name: 'name' in overrides ? overrides.name : 'Test User',
  address: 'address' in overrides ? overrides.address : { city: 'SF' },
  invoice_settings: {
    default_payment_method: 'defaultPaymentMethod' in overrides ? overrides.defaultPaymentMethod : 'pm_123',
  },
});

describe('Customer API', () => {
  const mockUserId = 'user_123';

  beforeEach(() => {
    vi.clearAllMocks();

    // Setup default auth success
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);

    // Setup default database response
    mockSelectWhere.mockResolvedValue([mockUser()]);
    mockUpdateWhere.mockResolvedValue(undefined);

    // Setup default Stripe mocks
    mockStripeCustomersRetrieve.mockResolvedValue(mockCustomer());
    mockStripeCustomersCreate.mockResolvedValue(mockCustomer({ id: 'cus_new' }));
    mockStripeCustomersDel.mockResolvedValue({ id: 'cus_123', deleted: true });
  });

  describe('GET /api/stripe/customer', () => {
    it('should return 401 when not authenticated', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'GET',
      }) as unknown as import('next/server').NextRequest;

      const response = await GET(request);

      expect(response.status).toBe(401);
    });

    it('should return 404 when user not found', async () => {
      mockSelectWhere.mockResolvedValue([]);

      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'GET',
      }) as unknown as import('next/server').NextRequest;

      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe('User not found');
    });

    it('given an agent account holding a stale customer id, should refuse 403 and never read the customer from Stripe', async () => {
      mockSelectWhere.mockResolvedValue([mockUser({ accountType: 'agent', email: 'agent-user_123@agents.pagespace.invalid' })]);

      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'GET',
      }) as unknown as import('next/server').NextRequest;

      const response = await GET(request);

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'Agent accounts are billed through their owner' });
      expect(mockStripeCustomersRetrieve).not.toHaveBeenCalled();
    });

    it('should return null customer when user has no Stripe customer', async () => {
      mockSelectWhere.mockResolvedValue([mockUser({ stripeCustomerId: null })]);

      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'GET',
      }) as unknown as import('next/server').NextRequest;

      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.customer).toBeNull();
    });

    it('should return customer details when customer exists', async () => {
      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'GET',
      }) as unknown as import('next/server').NextRequest;

      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.customer).toEqual({
        id: 'cus_123',
        email: 'test@example.com',
        name: 'Test User',
        address: { city: 'SF' },
        defaultPaymentMethod: 'pm_123',
      });
    });

    it('should clear DB reference and return null when customer deleted in Stripe', async () => {
      const frozenDate = new Date('2025-01-15T12:00:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(frozenDate);

      try {
        mockStripeCustomersRetrieve.mockResolvedValue({ id: 'cus_123', deleted: true });

        const request = new Request('https://example.com/api/stripe/customer', {
          method: 'GET',
        }) as unknown as import('next/server').NextRequest;

        const response = await GET(request);
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.customer).toBeNull();
        expect(mockUpdateSet).toHaveBeenCalledWith({
          stripeCustomerId: null,
          updatedAt: frozenDate,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('should return 500 on errors', async () => {
      mockStripeCustomersRetrieve.mockRejectedValue(new Error('Stripe error'));

      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'GET',
      }) as unknown as import('next/server').NextRequest;

      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to fetch customer');
    });
  });

  describe('POST /api/stripe/customer', () => {
    it('should return 401 when not authenticated', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'POST',
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);

      expect(response.status).toBe(401);
    });

    it('should return 404 when user not found', async () => {
      mockSelectWhere.mockResolvedValue([]);

      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'POST',
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe('User not found');
    });

    it('should return existing customer with created: false', async () => {
      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'POST',
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.created).toBe(false);
      expect(body.customer.id).toBe('cus_123');
      expect(mockStripeCustomersCreate).not.toHaveBeenCalled();
    });

    it('should create new customer when user has none', async () => {
      mockSelectWhere.mockResolvedValue([mockUser({
        stripeCustomerId: null,
        email: await encryptField('test@example.com'),
        name: await encryptField('Test User'),
      })]);

      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'POST',
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.created).toBe(true);
      expect(body.customer.id).toBe('cus_new');
      const [details] = mockStripeCustomersCreate.mock.calls[0];
      expect(details.email === 'test@example.com', 'Stripe receives the decrypted email').toBe(true);
      expect(details.name === 'Test User', 'Stripe receives the decrypted name').toBe(true);
    });

    it('given an agent account, should refuse with 403 and never create or retrieve a Stripe customer', async () => {
      // ADR 0008 Decision 8: an agent's AI spend bills its owner; a Stripe
      // customer needs an address that can receive invoices, and an agent's is
      // under the reserved .invalid domain.
      mockSelectWhere.mockResolvedValue([mockUser({ stripeCustomerId: null, accountType: 'agent', email: 'agent-user_123@agents.pagespace.invalid' })]);

      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'POST',
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(typeof body.error).toBe('string');
      expect(mockStripeCustomersCreate).not.toHaveBeenCalled();
      expect(mockStripeCustomersRetrieve).not.toHaveBeenCalled();
    });

    it('does not create a second customer when Stripe lookup temporarily fails', async () => {
      mockStripeCustomersRetrieve.mockRejectedValue(new StripeError('api_error'));

      const response = await POST(new Request('https://example.com/api/stripe/customer', {
        method: 'POST',
      }) as unknown as import('next/server').NextRequest);

      expect(response.status).toBe(500);
      expect(mockStripeCustomersCreate).not.toHaveBeenCalled();
    });

    it('replaces an existing reference that Stripe reports as missing', async () => {
      mockStripeCustomersRetrieve.mockRejectedValue(new StripeError('resource_missing'));

      const response = await POST(new Request('https://example.com/api/stripe/customer', {
        method: 'POST',
      }) as unknown as import('next/server').NextRequest);

      expect(response.status).toBe(200);
      expect(mockStripeCustomersCreate).toHaveBeenCalledTimes(1);
    });

    it('should create new customer when existing is deleted in Stripe', async () => {
      mockStripeCustomersRetrieve.mockResolvedValue({ id: 'cus_123', deleted: true });

      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'POST',
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.created).toBe(true);
      expect(mockStripeCustomersCreate).toHaveBeenCalledWith({
        email: 'test@example.com',
        name: 'Test User',
        metadata: { userId: 'user_123' },
      });
    });

    it('should save new customer ID to database', async () => {
      const frozenDate = new Date('2025-01-15T12:00:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(frozenDate);

      try {
        mockSelectWhere.mockResolvedValue([mockUser({ stripeCustomerId: null })]);

        const request = new Request('https://example.com/api/stripe/customer', {
          method: 'POST',
        }) as unknown as import('next/server').NextRequest;

        await POST(request);

        expect(mockUpdateSet).toHaveBeenCalledWith({
          stripeCustomerId: 'cus_new',
          updatedAt: frozenDate,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('should handle null user name when creating customer', async () => {
      mockSelectWhere.mockResolvedValue([mockUser({ stripeCustomerId: null, name: null })]);

      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'POST',
      }) as unknown as import('next/server').NextRequest;

      await POST(request);

      expect(mockStripeCustomersCreate).toHaveBeenCalledWith({
        email: 'test@example.com',
        name: undefined,
        metadata: { userId: 'user_123' },
      });
    });

    it('should rollback and delete Stripe customer if DB update fails', async () => {
      mockSelectWhere.mockResolvedValue([mockUser({ stripeCustomerId: null })]);
      mockUpdateWhere.mockRejectedValue(new Error('DB connection failed'));

      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'POST',
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to create customer');
      expect(mockStripeCustomersDel).toHaveBeenCalledWith('cus_new');
    });

    it('should return 500 on errors', async () => {
      mockSelectWhere.mockResolvedValue([mockUser({ stripeCustomerId: null })]);
      mockStripeCustomersCreate.mockRejectedValue(new Error('Stripe error'));

      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'POST',
      }) as unknown as import('next/server').NextRequest;

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to create customer');
    });
  });

  describe('Audit logging', () => {
    it('should log audit event on GET customer', async () => {
      const request = new Request('https://example.com/api/stripe/customer', {
        method: 'GET',
      }) as unknown as import('next/server').NextRequest;

      await GET(request);

      expect(auditRequest).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ eventType: 'data.read', userId: 'user_123', resourceType: 'billing_customer', resourceId: 'self' })
      );
    });
  });
});
