import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockSelect, mockSelectFrom, mockSelectWhere, mockCanConsumeAI, mockReleaseHold, mockResolveModelKeySource, mockGetAgentContextDrives } = vi.hoisted(() => ({
  mockResolveModelKeySource: vi.fn(),
  mockGetAgentContextDrives: vi.fn(),
  mockSelect: vi.fn(),
  mockSelectFrom: vi.fn(),
  mockSelectWhere: vi.fn(),
  mockCanConsumeAI: vi.fn(),
  mockReleaseHold: vi.fn(),
}));

vi.mock('@pagespace/db/db', () => ({ db: { select: mockSelect } }));
vi.mock('@pagespace/db/operators', () => ({ eq: vi.fn() }));
vi.mock('@pagespace/db/schema/auth', () => ({ users: { id: 'id', subscriptionTier: 'subscriptionTier' } }));
vi.mock('@pagespace/lib/billing/credit-gate', () => ({ canConsumeAI: mockCanConsumeAI }));
vi.mock('@pagespace/lib/billing/credit-consume', () => ({ releaseHold: mockReleaseHold }));
vi.mock('@pagespace/lib/billing/credit-pricing', () => ({ MAX_CHAT_INFLIGHT: 3 }));
vi.mock('@/lib/ai/core/model-key-source', () => ({ resolveModelKeySource: mockResolveModelKeySource, markManagedConversation: vi.fn(async () => undefined) }));
vi.mock('@pagespace/lib/services/drive-agent-service', () => ({ getAgentContextDrives: mockGetAgentContextDrives }));

import { acquireMentionCreditHold } from '../mention-credit-gate';

// Northwind: Marcus mentions the Research agent in a Product channel.
const PRODUCT_AUTOMATION = { kind: 'automation', driveId: 'drive-product', personPresent: true };

describe('acquireMentionCreditHold', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockSelect.mockReturnValue({ from: mockSelectFrom });
    mockSelectFrom.mockReturnValue({ where: mockSelectWhere });
    mockSelectWhere.mockResolvedValue([{ subscriptionTier: 'pro' }]);
    mockReleaseHold.mockResolvedValue(undefined);
  });

  it('SPEND-6 (partial) a channel mention names the channel\'s drive as consumer, never the sender\'s credits', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'hold-1', walletId: 'w-product' });

    await acquireMentionCreditHold({ userId: 'user-marcus', driveId: 'drive-product' });

    expect(mockCanConsumeAI).toHaveBeenCalledWith('user-marcus', 'pro', { spend: PRODUCT_AUTOMATION, maxInFlight: 3 });
  });

  it('SPEND-6 (partial) an allowed mention carries the drive wallet to settle on and releases its hold once', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'hold-1', walletId: 'w-product' });

    const hold = await acquireMentionCreditHold({ userId: 'user-marcus', driveId: 'drive-product' });
    if (!hold.allowed) throw new Error('expected an allowed hold');
    hold.release();
    hold.release();

    expect(hold.creditSpend).toEqual({ spend: PRODUCT_AUTOMATION, walletId: 'w-product', reservedHoldId: 'hold-1' });
    expect(mockReleaseHold).toHaveBeenCalledTimes(1);
    expect(mockReleaseHold).toHaveBeenCalledWith('hold-1');
  });

  it('SPEND-6 (partial) with only the sender funded and the drive wallet empty the mention is skipped, naming why', async () => {
    mockCanConsumeAI.mockResolvedValue({
      allowed: false,
      reason: 'source_refused',
      refusal: { source: 'drive_wallet', reason: 'drive_wallet_empty', options: [] },
    });

    const hold = await acquireMentionCreditHold({ userId: 'user-marcus', driveId: 'drive-product' });

    expect(hold).toEqual({ allowed: false, error: 'AI credit gate denied: source_refused (drive_wallet_empty)' });
    expect(mockCanConsumeAI).toHaveBeenCalledTimes(1);
  });

  it('SPEND-6 (partial) a mention with no drive has no wallet to spend and is skipped without gating anyone', async () => {
    const hold = await acquireMentionCreditHold({ userId: 'user-marcus', driveId: null });

    expect(hold).toEqual({ allowed: false, error: 'AI credit gate denied: no drive to spend' });
    expect(mockCanConsumeAI).not.toHaveBeenCalled();
  });

  it('BYOK (ADR 0009) decides the reply\'s key on its whole content scope (the agent\'s drive and its context drives) and reports the key it gated for', async () => {
    mockGetAgentContextDrives.mockResolvedValue([{ driveId: 'drive-org-context', driveName: 'Org', drivePrompt: 'x' }]);
    mockResolveModelKeySource.mockResolvedValue({ source: 'managed' });
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'hold-1', walletId: 'w-product' });

    const hold = await acquireMentionCreditHold({ userId: 'user-marcus', driveId: 'drive-product', keyScope: { provider: 'openai', agentId: 'agent-1', agentDriveId: 'drive-agent', conversationId: 'conv-1' } });

    expect([mockResolveModelKeySource.mock.calls[0]?.[0]?.contentDriveIds, hold.allowed ? hold.keySource : null, mockCanConsumeAI.mock.calls.length]).toEqual([['drive-agent', 'drive-org-context'], 'managed', 1]);
  });

  it('BYOK (ADR 0009) given a reply on the sender\'s own key, reserves nothing', async () => {
    mockGetAgentContextDrives.mockResolvedValue([]);
    mockResolveModelKeySource.mockResolvedValue({ source: 'user_key' });

    const hold = await acquireMentionCreditHold({ userId: 'user-marcus', driveId: 'drive-product', keyScope: { provider: 'openai', agentId: 'agent-1', agentDriveId: null } });

    expect([hold.allowed ? hold.keySource : null, mockCanConsumeAI.mock.calls.length]).toEqual(['user_key', 0]);
  });
});
