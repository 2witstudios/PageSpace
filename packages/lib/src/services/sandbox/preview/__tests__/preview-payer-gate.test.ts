import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { canPayerRunCode, type CanRunCodeDeps, type CanRunCodeResult } from '../../can-run-code';
import type { SubscriptionTier } from '../../../../billing/subscription-tiers';
import { createPreviewPayerGate, endsRunningPreview, PREVIEW_PAYER_RECHECK_MS, startPreviewRecheck } from '../preview-payer-gate';

const subject = { driveId: 'd1', ownerId: 'viewer-or-owner', envId: 'env1' };
const ok: CanRunCodeResult = { ok: true };
const refused: CanRunCodeResult = { ok: false, reason: 'tier_ineligible' };
const failed: CanRunCodeResult = { ok: false, reason: 'error' };

function gateWith(answer: () => Promise<CanRunCodeResult>) {
  let time = 0;
  const check = vi.fn(answer);
  return { gate: createPreviewPayerGate({ check, now: () => time }), check, advance: (ms: number) => { time += ms; } };
}

describe('createPreviewPayerGate', () => {
  it('looks the payer up once for a page load of many requests, together or one after another', async () => {
    const { gate, check, advance } = gateWith(async () => ok);
    await Promise.all(Array.from({ length: 40 }, () => gate(subject)));
    advance(PREVIEW_PAYER_RECHECK_MS - 1);
    expect(await gate(subject)).toEqual(ok);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('asks again once the interval has passed, and follows the new answer', async () => {
    let answer: CanRunCodeResult = ok;
    const { gate, check, advance } = gateWith(async () => answer);
    await gate(subject);
    answer = refused;
    expect(await gate(subject)).toEqual(ok);
    advance(PREVIEW_PAYER_RECHECK_MS);
    expect(await gate(subject)).toEqual(refused);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('shares an answer between sessions of one drive and env, and never between drives, envs or driveless owners', async () => {
    const { gate, check } = gateWith(async () => ok);
    await gate(subject);
    await gate({ ...subject, ownerId: 'someone-else' });
    expect(check).toHaveBeenCalledTimes(1);
    await gate({ ...subject, driveId: 'd2' });
    await gate({ ...subject, envId: 'env2' });
    await gate({ driveId: null, ownerId: 'a', envId: null });
    await gate({ driveId: null, ownerId: 'b', envId: null });
    expect(check).toHaveBeenCalledTimes(5);
  });

  it('never keeps an error, returned or thrown', async () => {
    const answers = [async () => failed, async () => { throw new Error('db down'); }, async () => ok];
    const { gate, check } = gateWith(() => answers.shift()!());
    expect(await gate(subject)).toEqual(failed);
    expect(await gate(subject)).toEqual(failed);
    expect(await gate(subject)).toEqual(ok);
    expect(check).toHaveBeenCalledTimes(3);
  });
});

describe('endsRunningPreview', () => {
  it('ends on a refusal, not on an error', () => {
    expect([ok, refused, { ok: false, reason: 'org_lapsed' } as const, failed].map(endsRunningPreview)).toEqual([false, true, true, false]);
  });
});

describe('canPayerRunCode', () => {
  const deps = (over: Partial<CanRunCodeDeps> = {}): CanRunCodeDeps => ({
    // Who is asking is not this check's question: reading it would be a bug.
    getUserDrivePermissions: async () => { throw new Error('must not be asked'); },
    getAgentAccessLevel: async () => { throw new Error('must not be asked'); },
    getDriveOrgPolicies: async () => { throw new Error('must not be asked'); },
    hasFreeCredits: async () => { throw new Error('must not be asked'); },
    lookupDriveBillingFacts: async () => ({ ownerId: 'payer', orgId: null }),
    getUserSubscriptionTier: async () => 'pro',
    isCodeExecutionEnabled: () => true,
    ...over,
  });
  const input = { driveId: 'd1', envId: 'env1', ownerId: 'member' };

  it("asks the plan of the drive's owner, never of the member whose session it is", async () => {
    const tiers: Record<string, SubscriptionTier> = { payer: 'pro', member: 'free' };
    const getUserSubscriptionTier = vi.fn(async (userId: string) => tiers[userId]!);
    expect(await canPayerRunCode({ ...input, deps: deps({ getUserSubscriptionTier }) })).toEqual({ ok: true });
    expect(getUserSubscriptionTier.mock.calls).toEqual([['payer']]);
  });

  it('refuses a payer whose plan does not cover the machine, and the kill switch', async () => {
    expect(await canPayerRunCode({ ...input, deps: deps({ getUserSubscriptionTier: async () => 'free' }) })).toEqual({ ok: false, reason: 'tier_ineligible' });
    expect(await canPayerRunCode({ ...input, deps: deps({ isCodeExecutionEnabled: () => false }) })).toEqual({ ok: false, reason: 'kill_switch_off' });
  });

  it('refuses a lapsed org and accepts an active one', async () => {
    const org = { lookupDriveBillingFacts: async () => ({ ownerId: 'lead', orgId: 'org1' }) };
    expect(await canPayerRunCode({ ...input, deps: deps({ ...org, isOrgLapsed: async () => true }) })).toEqual({ ok: false, reason: 'org_lapsed' });
    expect(await canPayerRunCode({ ...input, deps: deps({ ...org, isOrgLapsed: async () => false }) })).toEqual({ ok: true });
  });

  it('reports a check that could not be made as an error', async () => {
    const down = deps({ getUserSubscriptionTier: async () => { throw new Error('db down'); } });
    expect(await canPayerRunCode({ ...input, deps: down })).toEqual({ ok: false, reason: 'error' });
  });
});

describe('startPreviewRecheck', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('asks on the interval, survives a failed check, and refuses once', async () => {
    const answers = [async () => true, async () => { throw new Error('db down'); }, async () => false, async () => false];
    const mayContinue = vi.fn(() => answers.shift()!());
    const onRefused = vi.fn();
    startPreviewRecheck({ mayContinue, onRefused });
    await vi.advanceTimersByTimeAsync(PREVIEW_PAYER_RECHECK_MS - 1);
    expect(mayContinue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1 + PREVIEW_PAYER_RECHECK_MS);
    expect(mayContinue).toHaveBeenCalledTimes(2);
    expect(onRefused).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(PREVIEW_PAYER_RECHECK_MS * 5);
    expect(mayContinue).toHaveBeenCalledTimes(3);
    expect(onRefused).toHaveBeenCalledTimes(1);
  });

  it('after it is stopped it neither asks nor refuses, even with an answer on the way', async () => {
    let answer!: (allowed: boolean) => void;
    const mayContinue = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    const onRefused = vi.fn();
    const stop = startPreviewRecheck({ mayContinue, onRefused });
    await vi.advanceTimersByTimeAsync(PREVIEW_PAYER_RECHECK_MS);
    stop();
    answer(false);
    await vi.advanceTimersByTimeAsync(PREVIEW_PAYER_RECHECK_MS * 3);
    expect(mayContinue).toHaveBeenCalledTimes(1);
    expect(onRefused).not.toHaveBeenCalled();
  });
});
