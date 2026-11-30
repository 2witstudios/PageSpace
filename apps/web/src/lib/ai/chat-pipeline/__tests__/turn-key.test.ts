/**
 * BYOK (ADR 0009): the one key decision both chat turns make. Pinned: /help decides nothing; a worker keeps the key
 * its dispatching run was on (managed stays managed, a personal-key caller refuses a managed turn); a managed turn
 * marks its conversation before anything is saved.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const { mockMark } = vi.hoisted(() => ({ mockMark: vi.fn(async (_conversationId: unknown) => undefined) }));
vi.mock('@/lib/ai/core/model-key-source', () => ({ markManagedConversation: mockMark }));

import { decideTurnKey, markManagedTurn } from '../turn-key';

const decided = (source: 'managed' | 'user_key' | 'refused') => vi.fn(async () => (source === 'refused' ? { source, reason: 'byok_unavailable' as const } : { source }));

describe('decideTurnKey', () => {
  beforeEach(() => vi.clearAllMocks());

  it('given a solo /help, should decide nothing and mark nothing', async () => {
    const resolve = decided('user_key');
    const turnKey = await decideTurnKey({ soloHelp: true, callerKeySource: 'user_key', resolve });
    await markManagedTurn(turnKey as { source: 'managed'; runsModel: boolean }, 'c1');
    expect([turnKey, resolve.mock.calls.length, mockMark.mock.calls.length]).toEqual([{ source: 'managed', runsModel: false }, 0, 0]);
  });

  it('given a worker dispatched from a run on PageSpace\'s key, should stay managed without asking; deciding marks nothing until the turn marks it', async () => {
    const resolve = decided('user_key');
    const turnKey = await decideTurnKey({ soloHelp: false, callerKeySource: 'managed', resolve });
    const markedWhenDecided = mockMark.mock.calls.length;
    await markManagedTurn(turnKey as { source: 'managed'; runsModel: boolean }, 'c1');
    expect([turnKey, resolve.mock.calls.length, markedWhenDecided, mockMark.mock.calls]).toEqual([{ source: 'managed', runsModel: true }, 0, 0, [['c1']]]);
  });

  it('given a worker dispatched from a run on the person\'s key that would land on PageSpace\'s, should refuse it 409', async () => {
    const result = await decideTurnKey({ soloHelp: false, callerKeySource: 'user_key', resolve: decided('managed') });
    expect('refusal' in result ? result.refusal.status : null).toBe(409);
  });

  it('given the person\'s key unusable, should refuse 503; given their key, should run on it unmarked', async () => {
    const refused = await decideTurnKey({ soloHelp: false, callerKeySource: undefined, resolve: decided('refused') });
    const own = await decideTurnKey({ soloHelp: false, callerKeySource: 'user_key', resolve: decided('user_key') });
    await markManagedTurn(own as { source: 'user_key'; runsModel: boolean }, 'c1');
    expect(['refusal' in refused ? refused.refusal.status : null, own, mockMark.mock.calls.length]).toEqual([503, { source: 'user_key', runsModel: true }, 0]);
  });
});
