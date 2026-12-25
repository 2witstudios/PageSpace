import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { WorkflowStep } from '@pagespace/db/schema/workflows';

const {
  mockSelect,
  mockSelectFrom,
  mockSelectWhere,
  mockCanConsumeAI,
  mockReleaseHold,
  mockRunsOnOwnKey,
} = vi.hoisted(() => ({
  mockRunsOnOwnKey: vi.fn(),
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
vi.mock('@/lib/ai/core/model-key-source', () => ({ runsOnOwnKey: mockRunsOnOwnKey }));
vi.mock('@pagespace/lib/billing/credit-pricing', () => ({
  CREDIT_HOLD_ESTIMATE_CENTS: 10,
  MAX_CHAT_INFLIGHT: 3,
}));

import { acquireWorkflowCreditHold, creditAdmission, creditDeniedError } from '../workflow-credit-gate';

// Northwind's weekly digest: Marcus (user_1) created it in Product; its runs spend Product's wallet (SPEND-6).
const LEGACY_AI_WORKFLOW = { driveId: 'drive_product', createdBy: 'user_1', steps: null, prompt: 'Summarize', agentPageId: 'agent_1' };
const PRODUCT_AUTOMATION = { kind: 'automation', driveId: 'drive_product' };

describe('acquireWorkflowCreditHold', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockSelect.mockReturnValue({ from: mockSelectFrom });
    mockSelectFrom.mockReturnValue({ where: mockSelectWhere });
    mockSelectWhere.mockResolvedValue([{ subscriptionTier: 'pro' }]);
    mockReleaseHold.mockResolvedValue(undefined);
    mockRunsOnOwnKey.mockResolvedValue(false);
  });

  it('BYOK (ADR 0009) given a run on the creator\'s own OpenRouter key, should take no hold and need no PageSpace credits', async () => {
    mockRunsOnOwnKey.mockResolvedValue(true);
    const hold = await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'scheduled');
    expect([hold.allowed, mockCanConsumeAI.mock.calls.length, mockRunsOnOwnKey.mock.calls[0]?.[0]]).toEqual([true, 0, { userId: 'user_1', driveId: 'drive_product', agentPageIds: ['agent_1'] }]);
    // The executor must be told why no wallet is named, or it refuses the run (SPEND-6).
    expect(hold).toMatchObject({ creditSpend: { onOwnKey: true } });
  });

  it('BYOK (ADR 0009) given a manual Run pressed by someone other than the creator, should gate as before: their run is never on the creator\'s key', async () => {
    mockRunsOnOwnKey.mockResolvedValue(true);
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'hold_1', walletId: 'w_product' });
    await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'interactive', 'user_2');
    expect([mockCanConsumeAI.mock.calls.length, mockRunsOnOwnKey.mock.calls.length]).toEqual([1, 0]);
  });

  it('SPEND-6 (partial) a workflow run spends its drive\'s wallet, gated as the workflow\'s CREATOR (whose caps bind it, [D-OW-34]) — never their own credits', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'hold_1', walletId: 'w_product' });

    await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'scheduled');
    await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'interactive');

    expect(mockCanConsumeAI.mock.calls.map((call) => [call[0], call[2].spend])).toEqual([['user_1', PRODUCT_AUTOMATION], ['user_1', PRODUCT_AUTOMATION]]);
  });

  it('SPEND-6 (partial) a scheduled or task-trigger run whose creator left is refused, and the run error (and lastFireError) records creator_departed', async () => {
    mockCanConsumeAI.mockResolvedValue({
      allowed: false,
      reason: 'source_refused',
      refusal: { source: 'drive_wallet', reason: 'creator_departed', options: [] },
    });

    const admission = await creditAdmission(LEGACY_AI_WORKFLOW, 'scheduled')();

    expect(admission).toEqual({ admitted: false, error: 'AI credit gate denied: source_refused (creator_departed)', reason: 'source_refused' });
    expect(mockCanConsumeAI.mock.calls[0][0]).toBe('user_1');
  });

  it('SPEND-6 (partial) WAL-7 (partial) a scheduled run past its creator\'s cap is skipped, and the run error records source_cap_reached', async () => {
    mockCanConsumeAI.mockResolvedValue({
      allowed: false,
      reason: 'source_refused',
      refusal: { source: 'drive_wallet', reason: 'source_cap_reached', options: [] },
    });

    const admission = await creditAdmission(LEGACY_AI_WORKFLOW, 'scheduled')();

    expect(admission).toEqual({ admitted: false, error: 'AI credit gate denied: source_refused (source_cap_reached)', reason: 'source_refused' });
    expect(mockCanConsumeAI.mock.calls[0][0]).toBe('user_1');
  });

  it('WAL-7 (partial) a MANUAL Run is the caller\'s spend: gated as the person who pressed it, with a person present, so their caps bind; still the drive wallet', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'hold_1', walletId: 'w_product' });

    await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'interactive', 'user_admin');

    expect(mockCanConsumeAI.mock.calls[0][0]).toBe('user_admin');
    expect(mockCanConsumeAI.mock.calls[0][2].spend).toEqual({ kind: 'automation', driveId: 'drive_product', personPresent: true });
  });

  it('WAL-7 (partial) the run carries the person its gate bound, so its usage is COUNTED as them too: the presser for a manual Run, the creator for a scheduled one (review #2817 P2-3)', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'hold_1', walletId: 'w_product' });

    const manual = await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'interactive', 'user_admin');
    const scheduled = await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'scheduled');

    expect(manual).toMatchObject({ allowed: true, creditSpend: { walletId: 'w_product', userId: 'user_admin' } });
    expect(scheduled).toMatchObject({ allowed: true, creditSpend: { walletId: 'w_product', userId: 'user_1' } });
  });

  it('WAL-7 (partial) creditAdmission threads the caller to the gate; a scheduled admission names no person', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'hold_1', walletId: 'w_product' });
    await creditAdmission(LEGACY_AI_WORKFLOW, 'interactive', undefined, 'user_admin')();
    await creditAdmission(LEGACY_AI_WORKFLOW, 'scheduled')();
    expect(mockCanConsumeAI.mock.calls.map((c) => [c[0], c[2].spend])).toEqual([
      ['user_admin', { kind: 'automation', driveId: 'drive_product', personPresent: true }],
      ['user_1', PRODUCT_AUTOMATION],
    ]);
  });

  it('gates the billed user at their tier before any model runs', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'hold_1' });

    const hold = await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'scheduled');

    expect(hold.allowed).toBe(true);
    expect(mockCanConsumeAI).toHaveBeenCalledTimes(1);
    expect(mockCanConsumeAI.mock.calls[0][0]).toBe('user_1');
    expect(mockCanConsumeAI.mock.calls[0][1]).toBe('pro');
  });

  it('falls back to the free tier when the user row is missing', async () => {
    mockSelectWhere.mockResolvedValue([]);
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok' });

    await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'scheduled');

    expect(mockCanConsumeAI.mock.calls[0][1]).toBe('free');
  });

  it('returns the denial reason and takes no hold when the user cannot consume', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: false, reason: 'out_of_credits' });

    const hold = await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'scheduled');

    expect(hold).toEqual({ allowed: false, reason: 'out_of_credits' });
  });

  it('sizes the reservation by the number of ai steps in the chain', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok' });
    const steps: WorkflowStep[] = [
      { kind: 'ai', prompt: 'a' },
      { kind: 'tool', toolName: 'send_channel_message', args: {} },
      { kind: 'ai', prompt: 'b' },
    ];

    await acquireWorkflowCreditHold({ driveId: 'drive_product', createdBy: 'user_1', steps, prompt: '', agentPageId: null }, 'scheduled');

    expect(mockCanConsumeAI.mock.calls[0][2].estCostCents).toBe(20);
  });

  it('scheduled runs skip the interactive daily cap and the in-flight cap', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok' });

    await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'scheduled');

    expect(mockCanConsumeAI.mock.calls[0][2]).toEqual({ spend: PRODUCT_AUTOMATION, estCostCents: 10, skipDailyCap: true });
  });

  it('a task-completion (user-paced) run keeps the tier daily cap, and takes no in-flight cap', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok' });

    await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'user-paced');

    expect(mockCanConsumeAI.mock.calls[0][2]).toEqual({ spend: PRODUCT_AUTOMATION, estCostCents: 10 });
  });

  it('manual runs keep the daily cap and pass the interactive in-flight cap', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok' });

    await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'interactive');

    expect(mockCanConsumeAI.mock.calls[0][2]).toEqual({ spend: PRODUCT_AUTOMATION, estCostCents: 10, maxInFlight: 3 });
  });

  it('a deterministic-only chain runs no model, so it takes no gate and no hold', async () => {
    const steps: WorkflowStep[] = [{ kind: 'tool', toolName: 'send_channel_message', args: {} }];

    const hold = await acquireWorkflowCreditHold({ driveId: 'drive_product', createdBy: 'user_1', steps, prompt: '', agentPageId: null }, 'scheduled');

    expect(hold.allowed).toBe(true);
    expect(mockCanConsumeAI).not.toHaveBeenCalled();
    if (hold.allowed) hold.release();
    expect(mockReleaseHold).not.toHaveBeenCalled();
  });

  it('release frees the hold exactly once however often it is called', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'hold_1' });

    const hold = await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'scheduled');
    if (!hold.allowed) throw new Error('expected an allowed hold');
    hold.release();
    hold.release();

    expect(mockReleaseHold).toHaveBeenCalledTimes(1);
    expect(mockReleaseHold).toHaveBeenCalledWith('hold_1');
  });

  it('release is a no-op when the gate allowed without a hold row (billing off)', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'unlimited' });

    const hold = await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'scheduled');
    if (!hold.allowed) throw new Error('expected an allowed hold');
    hold.release();

    expect(mockReleaseHold).not.toHaveBeenCalled();
  });

  it('a failed release never throws into the caller', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'hold_1' });
    mockReleaseHold.mockRejectedValue(new Error('db down'));

    const hold = await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'scheduled');
    if (!hold.allowed) throw new Error('expected an allowed hold');

    await expect(hold.release()).resolves.toBeUndefined();
  });

  it('release resolves only once the hold row is deleted, so a run never reports done while its hold still counts', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'hold_1' });
    let deleteHold: () => void = () => undefined;
    mockReleaseHold.mockImplementation(() => new Promise<void>((resolve) => { deleteHold = resolve; }));

    const hold = await acquireWorkflowCreditHold(LEGACY_AI_WORKFLOW, 'scheduled');
    if (!hold.allowed) throw new Error('expected an allowed hold');
    let settled = false;
    const released = hold.release().then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    deleteHold();
    await released;
    expect(settled).toBe(true);
  });
});

describe('creditDeniedError', () => {
  it('names the gate and the reason, matching the trigger executors', () => {
    expect(creditDeniedError('out_of_credits')).toBe('AI credit gate denied: out_of_credits');
  });

  it('SPEND-6 (partial) a skipped run names why the drive wallet could not pay', () => {
    expect(creditDeniedError('source_refused', { source: 'drive_wallet', reason: 'drive_wallet_empty', options: [] }))
      .toBe('AI credit gate denied: source_refused (drive_wallet_empty)');
  });
});

describe('creditAdmission', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockSelect.mockReturnValue({ from: mockSelectFrom });
    mockSelectFrom.mockReturnValue({ where: mockSelectWhere });
    mockSelectWhere.mockResolvedValue([{ subscriptionTier: 'pro' }]);
    mockReleaseHold.mockResolvedValue(undefined);
  });

  it('gates nothing until the executor calls it (inside the run claim)', () => {
    creditAdmission(LEGACY_AI_WORKFLOW, 'scheduled');

    expect(mockCanConsumeAI).not.toHaveBeenCalled();
  });

  it('admits with a release that frees the hold', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'hold_1' });

    const admission = await creditAdmission(LEGACY_AI_WORKFLOW, 'scheduled')();
    if (!admission.admitted) throw new Error('expected admission');
    admission.release();

    expect(mockReleaseHold).toHaveBeenCalledWith('hold_1');
  });

  it('SPEND-6 (partial) an admitted run carries the wallet the gate reserved on, so the run settles on the drive wallet', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: true, reason: 'ok', holdId: 'hold_1', walletId: 'w_product' });

    const admission = await creditAdmission(LEGACY_AI_WORKFLOW, 'scheduled')();

    expect(admission).toMatchObject({ admitted: true, creditSpend: { spend: PRODUCT_AUTOMATION, walletId: 'w_product' } });
  });

  it('SPEND-6 (partial) an empty drive wallet refuses the run as a skip naming the wallet reason; the person is never gated instead', async () => {
    mockCanConsumeAI.mockResolvedValue({
      allowed: false,
      reason: 'source_refused',
      refusal: { source: 'drive_wallet', reason: 'drive_wallet_empty', options: [] },
    });
    const onDenied = vi.fn();

    const admission = await creditAdmission(LEGACY_AI_WORKFLOW, 'scheduled', onDenied)();

    expect(admission).toEqual({ admitted: false, error: 'AI credit gate denied: source_refused (drive_wallet_empty)', reason: 'source_refused' });
    expect(onDenied).toHaveBeenCalledWith('source_refused');
    expect(mockCanConsumeAI).toHaveBeenCalledTimes(1);
    expect(mockCanConsumeAI.mock.calls[0][2].spend).toEqual(PRODUCT_AUTOMATION);
  });

  it('given an unclaimed agent the gate refuses, should refuse with requires_funding as the admission reason', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: false, reason: 'requires_funding' });

    const admission = await creditAdmission(LEGACY_AI_WORKFLOW, 'interactive')();

    expect(admission).toEqual({ admitted: false, error: 'AI credit gate denied: requires_funding', reason: 'requires_funding' });
  });

  it('a transient refusal names too_many_in_flight, so the executor can give the claim back', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: false, reason: 'too_many_in_flight' });

    const admission = await creditAdmission(LEGACY_AI_WORKFLOW, 'scheduled')();

    expect(admission).toMatchObject({ admitted: false, reason: 'too_many_in_flight' });
  });

  it('refuses with the reason as the run error and hands the raw reason to onDenied', async () => {
    mockCanConsumeAI.mockResolvedValue({ allowed: false, reason: 'out_of_credits' });
    const onDenied = vi.fn();

    const admission = await creditAdmission(LEGACY_AI_WORKFLOW, 'interactive', onDenied)();

    expect(admission).toEqual({ admitted: false, error: 'AI credit gate denied: out_of_credits', reason: 'out_of_credits' });
    expect(onDenied).toHaveBeenCalledWith('out_of_credits');
  });
});
