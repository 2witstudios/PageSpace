import { afterAll, afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { db, pool } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { factories } from '@pagespace/db/test/factories';
import { encryptUserPii, getPiiIndexKey } from '@pagespace/lib/encryption/user-crypto';

const { mockRetrieve, mockCreate } = vi.hoisted(() => ({
  mockRetrieve: vi.fn(),
  mockCreate: vi.fn(),
}));

vi.mock('@/lib/stripe', () => ({
  stripe: { customers: { retrieve: mockRetrieve, create: mockCreate } },
  Stripe: { errors: { StripeError: class extends Error {} } },
}));
import { getOrCreateStripeCustomer } from '../stripe-customer';
import { AgentStripeCustomerRefusedError } from '@pagespace/lib/billing/stripe-customer-eligibility';

const user = (overrides: Partial<Parameters<typeof getOrCreateStripeCustomer>[0]> = {}) => ({
  id: 'user_1',
  email: 'a@example.com',
  name: 'A',
  stripeCustomerId: null,
  accountType: 'human' as const,
  ...overrides,
});

const fixtureIds: string[] = [];

async function encryptedAccount(stripeCustomerId: string | null) {
  const host = new URL(process.env.DATABASE_URL!).hostname;
  expect(['127.0.0.1', 'localhost', '[::1]', 'db', 'postgres'].includes(host)).toBe(true);
  const email = `${randomUUID()}@example.invalid`;
  const name = 'Billing fixture';
  const pii = await encryptUserPii({ email, name }, getPiiIndexKey());
  const row = await factories.createUser({ ...pii, stripeCustomerId });
  fixtureIds.push(row.id);
  return { row, email, name };
}

afterEach(async () => {
  if (fixtureIds.length) await db.delete(users).where(inArray(users.id, fixtureIds.splice(0)));
});

afterAll(async () => { await pool.end(); });

describe('getOrCreateStripeCustomer (admin)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockCreate.mockResolvedValue({ id: 'cus_new' });
  });

  it('given an agent account, should refuse before any Stripe call', async () => {
    await expect(
      getOrCreateStripeCustomer(user({ id: 'agent_1', accountType: 'agent' })),
    ).rejects.toBeInstanceOf(AgentStripeCustomerRefusedError);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('given an agent that already holds a customer id, should still refuse without retrieving it', async () => {
    await expect(
      getOrCreateStripeCustomer(user({ accountType: 'agent', stripeCustomerId: 'cus_old' })),
    ).rejects.toBeInstanceOf(AgentStripeCustomerRefusedError);
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('creates a customer with decrypted account details', async () => {
    const { row, email, name } = await encryptedAccount(null);
    expect(await getOrCreateStripeCustomer(row)).toBe('cus_new');
    const [details] = mockCreate.mock.calls[0];
    expect(details.email === email, 'Stripe receives the decrypted email').toBe(true);
    expect(details.name === name, 'Stripe receives the decrypted name').toBe(true);

    const [stored] = await db.select().from(users).where(eq(users.id, row.id));
    expect(stored.stripeCustomerId).toBe('cus_new');
    expect(stored.email === row.email && stored.name === row.name, 'profile remains encrypted').toBe(true);
  });

  it('reuses a live Stripe customer for an encrypted account', async () => {
    mockRetrieve.mockResolvedValue({ id: 'cus_existing' });
    const { row } = await encryptedAccount('cus_existing');

    expect(await getOrCreateStripeCustomer(row)).toBe('cus_existing');
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
