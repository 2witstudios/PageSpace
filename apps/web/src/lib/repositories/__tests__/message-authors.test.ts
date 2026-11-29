import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockWhere, mockSelect } = vi.hoisted(() => ({ mockWhere: vi.fn(), mockSelect: vi.fn() }));

vi.mock('@pagespace/db/db', () => ({
  db: { select: mockSelect },
}));
vi.mock('@pagespace/db/schema/auth', () => ({ users: { id: 'users.id', name: 'users.name', accountType: 'users.account_type' } }));
vi.mock('@pagespace/db/schema/members', () => ({ userProfiles: { userId: 'user_profiles.user_id', displayName: 'user_profiles.display_name' } }));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((field: unknown, value: unknown) => ({ kind: 'eq', field, value })),
  inArray: vi.fn((field: unknown, values: unknown) => ({ kind: 'inArray', field, values })),
}));
vi.mock('@pagespace/lib/encryption/field-crypto', () => ({
  decryptFieldValuesOnce: vi.fn(async () => (value: string | null) => (value ? value.replace(/^enc:/, '') : null)),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { ai: { warn: vi.fn() } } }));

import { authorDisplayName, messageAuthorsById } from '../message-authors';
import { inArray } from '@pagespace/db/operators';

beforeEach(() => {
  vi.clearAllMocks();
  mockSelect.mockReturnValue({ from: vi.fn(() => ({ leftJoin: vi.fn(() => ({ where: mockWhere })) })) });
});

describe('authorDisplayName — the one rule every reader and the broadcast use', () => {
  it('prefers the profile’s display name, then the account’s name', () => {
    expect([
      authorDisplayName('Ada L.', 'Ada Lovelace'),
      authorDisplayName(null, 'Ada Lovelace'),
      authorDisplayName(undefined, null),
    ]).toEqual(['Ada L.', 'Ada Lovelace', null]);
  });
});

describe('messageAuthorsById', () => {
  it('reads each distinct author once, with the decrypted account name as the fallback', async () => {
    mockWhere.mockResolvedValue([
      { id: 'u-ada', name: 'enc:Ada Lovelace', accountType: 'user', profileName: 'Ada L.' },
      { id: 'u-bot', name: 'enc:Support', accountType: 'agent', profileName: null },
    ]);
    const authors = await messageAuthorsById(['u-ada', 'u-bot', 'u-ada', null]);

    expect(vi.mocked(inArray)).toHaveBeenCalledWith('users.id', ['u-ada', 'u-bot']);
    expect(Object.fromEntries(authors)).toEqual({
      'u-ada': { userName: 'Ada L.', userAccountType: 'user' },
      'u-bot': { userName: 'Support', userAccountType: 'agent' },
    });
  });

  it('asks nothing when there is no author', async () => {
    expect((await messageAuthorsById([null, undefined])).size).toBe(0);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it('answers with no authors when the read fails', async () => {
    mockWhere.mockRejectedValue(new Error('db down'));

    expect((await messageAuthorsById(['u-ada'])).size).toBe(0);
  });
});
