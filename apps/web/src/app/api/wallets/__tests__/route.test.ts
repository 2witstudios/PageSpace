/**
 * HTTP surface of the account wallet routes (Spec UI-10, SPEND-2, SPEND-3, X-1). The service
 * behaviour (what each person lists, which wallets a conversation may store, owner-only) is
 * proven against Postgres in drive-wallet-service.integration.test.ts; these pin what the
 * routes add: authentication, the refusal of drive-scoped tokens on account-wide reads, body
 * validation, and the `?driveId=` context for a global conversation.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';
import type { AuthError, MCPAuthResult, SessionAuthResult } from '@/lib/auth';
import type { ConversationSpendRead, MyWallets, WalletServiceError } from '@pagespace/lib/services/drive-wallet-service';

vi.mock('@pagespace/lib/services/drive-wallet-service', () => ({
  listMyWallets: vi.fn(),
  setPersonalDefaultSource: vi.fn(),
  getConversationSpend: vi.fn(),
  setConversationSpend: vi.fn(),
  getDriveSpend: vi.fn(),
}));
vi.mock('@/lib/conversations/new-assistant-chat', () => ({ NewChatPlaceUnavailableError: class extends Error {}, pageForNewAssistantChat: vi.fn(async () => null), driveForNewAssistantChat: vi.fn(async () => null) }));
const homeDriveOf = vi.hoisted(() => vi.fn(async (): Promise<string | null> => null));
vi.mock('@/lib/ai/core/imago-agent-context', () => ({ findOwnImagoHomeDriveId: homeDriveOf }));
vi.mock('@/lib/repositories/conversation-repository', () => ({ conversationRepository: { getConversation: vi.fn(async () => null), createConversation: vi.fn() } }));
vi.mock('@/lib/repositories/resolve-or-create-conversation', () => ({ resolveOrCreateConversation: vi.fn() }));
vi.mock('@/lib/repositories/conversation-id', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/repositories/conversation-id')>(), isNewConversationId: () => true }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    api: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    security: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  },
}));
vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: (r: unknown) => typeof r === 'object' && r !== null && 'error' in r,
  isMCPAuthResult: (r: { tokenType?: string }) => r.tokenType === 'mcp',
  getAllowedDriveIds: (r: { allowedDriveIds?: string[] }) => r.allowedDriveIds ?? [],
  checkMCPDriveScope: vi.fn(() => null),
}));

import { GET as LIST } from '../route';
import { PUT as SET_DEFAULT } from '../default/route';
import { GET as GET_SOURCE, PUT as SET_SOURCE } from '../conversations/[conversationId]/route';
import { GET as GET_DRIVE_SOURCE } from '../drives/[driveId]/route';
import { listMyWallets, setPersonalDefaultSource, getConversationSpend, setConversationSpend, getDriveSpend } from '@pagespace/lib/services/drive-wallet-service';
import { authenticateRequestWithOptions, checkMCPDriveScope } from '@/lib/auth';

import { pageForNewAssistantChat } from '@/lib/conversations/new-assistant-chat';
import { ConversationOwnershipError, ConversationHistoryDeletedError } from '@/lib/repositories/conversation-id';
import { resolveOrCreateConversation } from '@/lib/repositories/resolve-or-create-conversation';
const session = (userId: string): SessionAuthResult => ({
  userId, tokenVersion: 0, tokenType: 'session', sessionId: 's-1', role: 'user', adminRoleVersion: 0,
});
const token = (userId: string, allowedDriveIds: string[]): MCPAuthResult => ({
  userId, tokenType: 'mcp', tokenId: 'tok-1', allowedDriveIds, role: 'user', tokenVersion: 0, adminRoleVersion: 0,
});

const req = (method: string, url: string, body?: unknown) =>
  new Request(`https://example.com${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

// Typed as the service's own results, so a fixture cannot drift from the real response shape.
const myWallets: MyWallets = {
  personal: { walletId: 'w-marcus', remainingCents: 5_000, remainingCredits: '5,000', defaultSpendSource: null },
  driveWallets: [{ driveId: 'd-product', driveName: 'Product', walletId: 'w-product', status: 'active', remainingCents: 116_442, remainingCredits: '116,442', mySpentCents: 0, mySpentCredits: '0' }],
  seats: [{ orgId: 'o-northwind', orgName: 'Northwind Labs', walletId: 'w-pool', allowanceCents: 15_000, allowanceCredits: '15,000', spentCents: 9_600, spentCredits: '9,600', remainingCents: 5_400, remainingCredits: '5,400' }],
  funds: { driveWallets: [], pools: [], donations: [] },
};

const conv = { params: Promise.resolve({ conversationId: 'c-1' }) };
const sourceRead: ConversationSpendRead = {
  ok: true,
  conversationId: 'c-1',
  driveId: 'd-product',
  chosenWalletId: 'w-pool',
  canChoose: true,
  options: [{ source: 'seat_allowance', walletId: 'w-pool', label: 'Northwind Labs seat', driveName: 'Product', orgName: 'Northwind Labs', remainingCents: 9_000, remainingCredits: '9,000' }],
  resolved: { kind: 'spend', source: 'seat_allowance', walletId: 'w-pool', fallbackApplied: false, fallbackFrom: null, fallbackFromWalletId: null, entitlementTier: 'business' },
};

const authFailure: AuthError = { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue(session('u-marcus'));
});

describe('GET /api/wallets', () => {
  it('UI-10 (partial) lists what the caller spends from and funds', async () => {
    vi.mocked(listMyWallets).mockResolvedValue(myWallets);
    const res = await LIST(req('GET', '/api/wallets'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(myWallets);
    expect(listMyWallets).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-marcus' }), 'session');
  });

  it('X-1 (partial) an unscoped token may list; a drive-scoped token is refused (the list spans drives)', async () => {
    vi.mocked(listMyWallets).mockResolvedValue(myWallets);
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(token('u-marcus', []));
    expect((await LIST(req('GET', '/api/wallets'))).status).toBe(200);
    vi.mocked(listMyWallets).mockClear();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(token('u-marcus', ['d-product']));
    expect((await LIST(req('GET', '/api/wallets'))).status).toBe(403);
    expect(listMyWallets).not.toHaveBeenCalled();
  });

  it('an authentication failure is returned as is', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(authFailure);
    expect((await LIST(req('GET', '/api/wallets'))).status).toBe(401);
  });
});

describe('PUT /api/wallets/default', () => {
  it('SPEND-3 (partial) sets or clears the caller\'s default source; CSRF on a session', async () => {
    vi.mocked(setPersonalDefaultSource).mockResolvedValue({ ok: true, defaultSpendSource: 'own_credits' });
    const res = await SET_DEFAULT(req('PUT', '/api/wallets/default', { source: 'own_credits' }));
    expect(await res.json()).toEqual({ defaultSpendSource: 'own_credits' });
    expect(setPersonalDefaultSource).toHaveBeenCalledWith('u-marcus', 'own_credits', 'session');
    expect(vi.mocked(authenticateRequestWithOptions).mock.calls[0][1]).toEqual({ allow: ['session', 'mcp'], requireCSRF: true });
    vi.mocked(setPersonalDefaultSource).mockResolvedValue({ ok: true, defaultSpendSource: null });
    await SET_DEFAULT(req('PUT', '/api/wallets/default', { source: null }));
    expect(setPersonalDefaultSource).toHaveBeenLastCalledWith('u-marcus', null, 'session');
  });

  it('refuses a kind that is not a source, and a missing field', async () => {
    for (const body of [{ source: 'org_pool' }, {}]) {
      expect((await SET_DEFAULT(req('PUT', '/api/wallets/default', body))).status).toBe(400);
    }
    expect(setPersonalDefaultSource).not.toHaveBeenCalled();
  });
});

describe('/api/wallets/conversations/[conversationId]', () => {
  it('SPEND-2 (partial) GET answers the stored choice, the options and what the gate would spend', async () => {
    vi.mocked(getConversationSpend).mockResolvedValue(sourceRead);
    const res = await GET_SOURCE(req('GET', '/api/wallets/conversations/c-1'), conv);
    const { ok: _ok, ...body } = sourceRead;
    expect(await res.json()).toEqual(body);
    expect(getConversationSpend).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-marcus', via: 'credential' }), 'c-1', null);
  });

  it('SPEND-3 (partial) a global conversation passes ?driveId= as the context for its options', async () => {
    vi.mocked(getConversationSpend).mockResolvedValue(sourceRead);
    await GET_SOURCE(req('GET', '/api/wallets/conversations/c-1?driveId=d-product'), conv);
    expect(getConversationSpend).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-marcus', via: 'credential' }), 'c-1', 'd-product');
  });

  it('SPEND-3 (partial) PUT stores a wallet or clears it, CSRF on a session; the service\'s refusal is passed on', async () => {
    vi.mocked(setConversationSpend).mockResolvedValue(sourceRead);
    expect((await SET_SOURCE(req('PUT', '/api/wallets/conversations/c-1', { walletId: 'w-pool' }), conv)).status).toBe(200);
    expect(setConversationSpend).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-marcus', via: 'credential' }), 'c-1', 'w-pool', 'session', null);
    expect(vi.mocked(authenticateRequestWithOptions).mock.calls[0][1]).toEqual({ allow: ['session', 'mcp'], requireCSRF: true });

    vi.mocked(setConversationSpend).mockResolvedValue({ ok: false, status: 400, code: 'wallet_not_available', message: 'no' });
    const refused = await SET_SOURCE(req('PUT', '/api/wallets/conversations/c-1', { walletId: 'w-lena' }), conv);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: 'no', code: 'wallet_not_available' });
  });

  it('SPEND-3 (partial) someone else\'s conversation is the service\'s 404; a bad body is 400', async () => {
    vi.mocked(getConversationSpend).mockResolvedValue({ ok: false, status: 404, code: 'not_found', message: 'Conversation not found' });
    expect((await GET_SOURCE(req('GET', '/api/wallets/conversations/c-1'), conv)).status).toBe(404);
    expect((await SET_SOURCE(req('PUT', '/api/wallets/conversations/c-1', {}), conv)).status).toBe(400);
    expect(setConversationSpend).not.toHaveBeenCalled();
  });

  it('X-1 (partial) a drive-scoped token cannot read a conversation\'s source', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(token('u-marcus', ['d-product']));
    expect((await GET_SOURCE(req('GET', '/api/wallets/conversations/c-1'), conv)).status).toBe(403);
    expect(getConversationSpend).not.toHaveBeenCalled();
  });
});

describe('[D-OW-26] an MCP/CLI token on the account routes', () => {
  const refusal: WalletServiceError = { ok: false, status: 403, code: 'mcp_token_cannot_change_spend_source', message: 'An access token cannot change what a conversation or account spends from; sign in to change it' };

  it('SPEND-3 (partial) changing a conversation\'s source or the default with a token answers the service\'s typed refusal', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(token('u-marcus', []));
    vi.mocked(setConversationSpend).mockResolvedValue(refusal);
    vi.mocked(setPersonalDefaultSource).mockResolvedValue(refusal);
    const a = await SET_SOURCE(req('PUT', '/api/wallets/conversations/c-1', { walletId: 'w-pool' }), conv);
    const b = await SET_DEFAULT(req('PUT', '/api/wallets/default', { source: 'own_credits' }));
    for (const res of [a, b]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: refusal.message, code: 'mcp_token_cannot_change_spend_source' });
    }
    expect(setConversationSpend).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-marcus', via: 'credential' }), 'c-1', 'w-pool', 'mcp', null);
    expect(setPersonalDefaultSource).toHaveBeenCalledWith('u-marcus', 'own_credits', 'mcp');
  });

  it('SPEND-9 (partial) listing with an unscoped token names the token credential (the service drops pool balances)', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(token('u-marcus', []));
    vi.mocked(listMyWallets).mockResolvedValue(myWallets);
    await LIST(req('GET', '/api/wallets'));
    expect(listMyWallets).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-marcus' }), 'mcp');
  });
});

describe('/api/wallets/drives/[driveId]', () => {
  const drive = { params: Promise.resolve({ driveId: 'd-product' }) };

  it('SPEND-2 (partial) GET answers the drive\'s options and what a new conversation there would spend, for the header chip with no conversation open', async () => {
    vi.mocked(getDriveSpend).mockResolvedValue({ ok: true, driveId: 'd-product', options: sourceRead.options, resolved: sourceRead.resolved });
    const res = await GET_DRIVE_SOURCE(req('GET', '/api/wallets/drives/d-product'), drive);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ driveId: 'd-product', options: sourceRead.options, resolved: sourceRead.resolved });
    expect(getDriveSpend).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-marcus' }), 'd-product');
  });

  it('a drive the caller cannot open is the service\'s 404', async () => {
    vi.mocked(getDriveSpend).mockResolvedValue({ ok: false, status: 404, code: 'not_found', message: 'Drive not found' });
    const res = await GET_DRIVE_SOURCE(req('GET', '/api/wallets/drives/d-product'), drive);
    expect(res.status).toBe(404);
  });

  it('X-1 (partial) a token whose scope excludes the drive is refused before the service is asked', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(token('u-marcus', ['d-other']));
    vi.mocked(checkMCPDriveScope).mockReturnValueOnce(NextResponse.json({ error: 'scope' }, { status: 403 }));
    const res = await GET_DRIVE_SOURCE(req('GET', '/api/wallets/drives/d-product'), drive);
    expect(res.status).toBe(403);
    expect(getDriveSpend).not.toHaveBeenCalled();
  });
});


describe('SPEND-2/3 global draft source choice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(session('u-marcus'));
    vi.mocked(getDriveSpend).mockResolvedValue({ ok: true, driveId: 'd-product', options: [{ walletId: 'w-own' }] as never, resolved: { kind: 'spend', walletId: 'w-own' } as never });
    vi.mocked(resolveOrCreateConversation).mockResolvedValue({ isNew: true, conversation: { id: 'cnew', userId: 'u-marcus', type: 'global', chosenWalletId: 'w-own' } as never });
    vi.mocked(getConversationSpend).mockResolvedValue({ ok: true, conversationId: 'cnew', driveId: 'd-product', chosenWalletId: 'w-own', canChoose: true, options: [], resolved: { kind: 'spend', walletId: 'w-own' } as never });
  });
  const draft = { params: Promise.resolve({ conversationId: 'cnew' }) };
  const chooseDraft = (walletId = 'w-own') => SET_SOURCE(req('PUT', '/api/wallets/conversations/cnew?driveId=d-product', { walletId, createGlobalDraft: true }), draft);

  it('Given a fresh global draft, should materialize only on an explicit valid choice with that wallet in the insert', async () => {
    const response = await chooseDraft();
    expect(response.status).toBe(200);
    expect(resolveOrCreateConversation).toHaveBeenCalledWith('u-marcus', 'cnew', undefined, { initialChosenWalletId: 'w-own' });
    expect(getDriveSpend).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-marcus', via: 'credential' }), 'd-product');
    expect(setConversationSpend).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({ chosenWalletId: 'w-own' });
  });

  it('Given a page whose drive is not found, should choose nothing from the drive in view and ask to try again', async () => {
    vi.mocked(pageForNewAssistantChat).mockResolvedValueOnce('p-imago');
    const response = await chooseDraft();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'new_chat_unavailable' });
    expect(getDriveSpend).not.toHaveBeenCalled();
    expect(resolveOrCreateConversation).not.toHaveBeenCalled();
  });

  it('Given an invalid wallet or inaccessible drive, should create nothing', async () => {
    expect((await chooseDraft('w-stranger')).status).toBe(400);
    expect(resolveOrCreateConversation).not.toHaveBeenCalled();
    vi.mocked(getDriveSpend).mockResolvedValueOnce({ ok: false, status: 404, code: 'not_found', message: 'no access' });
    expect((await chooseDraft()).status).toBe(404);
    expect(resolveOrCreateConversation).not.toHaveBeenCalled();
  });

  it('Given an MCP credential, should refuse the money action before reading or creating a draft', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(token('u-marcus', ['d-product']));
    const response = await chooseDraft();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'mcp_token_cannot_change_spend_source' });
    expect(getDriveSpend).not.toHaveBeenCalled();
    expect(resolveOrCreateConversation).not.toHaveBeenCalled();
  });

  it.each([ConversationOwnershipError, ConversationHistoryDeletedError])('Given a foreign, non-global or history-deleted id, should refuse without changing its choice (%s)', async ErrorClass => {
    vi.mocked(resolveOrCreateConversation).mockRejectedValueOnce(new ErrorClass());
    expect((await chooseDraft()).status).toBe(404);
    expect(setConversationSpend).not.toHaveBeenCalled();
  });
});
