import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@pagespace/db/db', () => ({ db: { update: vi.fn() } }));
vi.mock('@pagespace/db/schema/auth', () => ({ users: { id: 'id', tokenVersion: 'tokenVersion' } }));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(() => 'eq'),
  sql: Object.assign((parts: TemplateStringsArray) => ({ sql: parts.join('') }), { placeholder: vi.fn() }),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { auth: { info: vi.fn(), error: vi.fn() } },
}));
vi.mock('@pagespace/lib/deployment-mode', () => ({ isCloud: vi.fn() }));
vi.mock('@pagespace/lib/repositories/data-subject-request-repository', () => ({
  dataSubjectRequestRepository: {
    create: vi.fn(),
    appendStepResult: vi.fn(),
    markQueued: vi.fn(),
    markFailed: vi.fn(),
  },
}));
vi.mock('@/lib/stripe/client', () => ({ stripe: { customers: { del: vi.fn() } } }));
vi.mock('../clear-sites', () => ({ clearSitesOfQueuedErasure: vi.fn() }));
vi.mock('@pagespace/lib/realtime/kick-client', () => ({ closeConnectionsOfEndedSessions: vi.fn() }));
vi.mock('../enqueue', () => ({ enqueueAccountErasure: vi.fn() }));
vi.mock('@pagespace/lib/auth/apple/revoke-apple-tokens', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pagespace/lib/auth/apple/revoke-apple-tokens')>();
  return { ...actual, revokeAndDiscardAppleTokens: vi.fn() };
});

import { lodgeAndEnqueueErasure } from '../request-erasure';
import { db } from '@pagespace/db/db';
import { closeConnectionsOfEndedSessions } from '@pagespace/lib/realtime/kick-client';
import { isCloud } from '@pagespace/lib/deployment-mode';
import { dataSubjectRequestRepository } from '@pagespace/lib/repositories/data-subject-request-repository';
import { stripe } from '@/lib/stripe/client';
import { clearSitesOfQueuedErasure } from '../clear-sites';
import { enqueueAccountErasure } from '../enqueue';
import { revokeAndDiscardAppleTokens } from '@pagespace/lib/auth/apple/revoke-apple-tokens';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const repo = vi.mocked(dataSubjectRequestRepository);

beforeEach(() => {
  vi.clearAllMocks();
  repo.create.mockResolvedValue({
    id: 'dsr_1',
    slaDeadline: new Date('2026-03-01T00:00:00.000Z'),
  } as never);
  repo.appendStepResult.mockResolvedValue(undefined);
  repo.markQueued.mockResolvedValue(1);
  repo.markFailed.mockResolvedValue(undefined);
  const whereFn = vi.fn().mockResolvedValue(undefined);
  const setFn = vi.fn().mockReturnValue({ where: whereFn });
  vi.mocked(db.update).mockReturnValue({ set: setFn } as never);
  vi.mocked(enqueueAccountErasure).mockResolvedValue('job_1');
  vi.mocked(isCloud).mockReturnValue(false);
  vi.mocked(revokeAndDiscardAppleTokens).mockResolvedValue({ hadTokens: false, revoked: 0, failed: 0, unconfigured: false });
});

const baseInput = {
  subjectUserId: 'u1',
  subjectEmail: 'a@b.com',
  stripeCustomerId: null,
  caller: credentialActor('u1', null),
  requestedByType: 'self' as const,
  forceDelete: false,
  subjectAppleLinked: false,
};

describe('lodgeAndEnqueueErasure', () => {
  it('clears the published sites once the request is queued', async () => {
    await lodgeAndEnqueueErasure({ ...baseInput, forceDelete: true });
    expect(clearSitesOfQueuedErasure).toHaveBeenCalledWith('dsr_1');
    expect(vi.mocked(clearSitesOfQueuedErasure).mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(repo.markQueued).mock.invocationCallOrder[0]);
  });

  it('leaves the published sites alone when the request cannot be queued', async () => {
    vi.mocked(enqueueAccountErasure).mockRejectedValue(new Error('processor down'));
    await expect(lodgeAndEnqueueErasure(baseInput)).rejects.toThrow('processor down');
    expect(clearSitesOfQueuedErasure).not.toHaveBeenCalled();
  });

  it('should create the DSR first, enqueue, then mark it queued with the jobId', async () => {
    const result = await lodgeAndEnqueueErasure(baseInput);

    expect(repo.create).toHaveBeenCalledTimes(1);
    expect(enqueueAccountErasure).toHaveBeenCalledWith({
      requestId: 'dsr_1',
      userId: 'u1',
      caller: credentialActor('u1', null),
    });
    expect(repo.markQueued).toHaveBeenCalledWith('dsr_1', 'job_1');
    expect(result).toEqual({
      requestId: 'dsr_1',
      jobId: 'job_1',
      slaDeadline: new Date('2026-03-01T00:00:00.000Z'),
      appleSignIn: 'none',
      stripeCustomer: 'skipped',
    });
  });

  it('should bump the subject tokenVersion to lock sessions immediately', async () => {
    await lodgeAndEnqueueErasure(baseInput);
    expect(db.update).toHaveBeenCalled();
    expect(vi.mocked(closeConnectionsOfEndedSessions).mock.calls).toEqual([['u1']]);
  });

  it('given non-cloud, should record stripe step as skipped (no Stripe call)', async () => {
    await lodgeAndEnqueueErasure(baseInput);
    expect(stripe.customers.del).not.toHaveBeenCalled();
    expect(repo.appendStepResult).toHaveBeenCalledWith(
      'dsr_1',
      expect.objectContaining({ step: 'stripe-customer', status: 'skipped' })
    );
  });

  it('given cloud + stripeCustomerId, should delete the customer and record ok', async () => {
    vi.mocked(isCloud).mockReturnValue(true);
    vi.mocked(stripe.customers.del).mockResolvedValue({} as never);
    await lodgeAndEnqueueErasure({ ...baseInput, stripeCustomerId: 'cus_1' });
    expect(stripe.customers.del).toHaveBeenCalledWith('cus_1');
    expect(repo.appendStepResult).toHaveBeenCalledWith(
      'dsr_1',
      expect.objectContaining({ step: 'stripe-customer', status: 'ok' })
    );
  });

  it('given Stripe failure, should record failed but still enqueue (never block erasure)', async () => {
    vi.mocked(isCloud).mockReturnValue(true);
    vi.mocked(stripe.customers.del).mockRejectedValue(new Error('stripe down'));
    const result = await lodgeAndEnqueueErasure({ ...baseInput, stripeCustomerId: 'cus_1' });
    expect(repo.appendStepResult).toHaveBeenCalledWith(
      'dsr_1',
      expect.objectContaining({ step: 'stripe-customer', status: 'failed' })
    );
    expect(result.jobId).toBe('job_1');
  });

  it('given enqueue throws, should mark the DSR failed (not leave it pending) and rethrow', async () => {
    vi.mocked(enqueueAccountErasure).mockRejectedValue(new Error('processor down'));
    await expect(lodgeAndEnqueueErasure(baseInput)).rejects.toThrow('processor down');
    expect(repo.markFailed).toHaveBeenCalledWith('dsr_1', expect.stringContaining('processor down'));
    expect(repo.markQueued).not.toHaveBeenCalled();
  });

  it('given enqueue throws, should NOT lock the subject out (erasure never queued)', async () => {
    // Locking sessions on a failed enqueue would log the user out behind a
    // "deletion failed" error while their account still exists. The bump must
    // only happen once the job is durably queued.
    vi.mocked(enqueueAccountErasure).mockRejectedValue(new Error('processor down'));
    await expect(lodgeAndEnqueueErasure(baseInput)).rejects.toThrow('processor down');
    expect(db.update).not.toHaveBeenCalled();
  });

  describe('Sign in with Apple revocation (Guideline 5.1.1(v), TN3194)', () => {
    it('given stored Apple tokens, should revoke and discard them BEFORE the job is queued, and record the step', async () => {
      const order: string[] = [];
      vi.mocked(revokeAndDiscardAppleTokens).mockImplementation(async () => {
        order.push('revoke');
        return { hadTokens: true, revoked: 1, failed: 0, unconfigured: false };
      });
      vi.mocked(enqueueAccountErasure).mockImplementation(async () => {
        order.push('enqueue');
        return 'job_1';
      });

      const result = await lodgeAndEnqueueErasure({ ...baseInput, subjectAppleLinked: true });

      expect(revokeAndDiscardAppleTokens).toHaveBeenCalledWith('u1');
      // The worker's delete-user cascades the token rows away; revoking first
      // means the rows are still there to read.
      expect(order).toEqual(['revoke', 'enqueue']);
      expect(repo.appendStepResult).toHaveBeenCalledWith(
        'dsr_1',
        expect.objectContaining({ step: 'revoke-apple-tokens', status: 'ok', detail: 'revoked=1 failed=0' }),
      );
      expect(result.appleSignIn).toBe('revoked');
    });

    it('given Apple fails to revoke, should record the failure, still queue the erasure and tell the user to finish manually', async () => {
      vi.mocked(revokeAndDiscardAppleTokens).mockResolvedValue({ hadTokens: true, revoked: 0, failed: 1, unconfigured: false });

      const result = await lodgeAndEnqueueErasure({ ...baseInput, subjectAppleLinked: true });

      expect(repo.appendStepResult).toHaveBeenCalledWith(
        'dsr_1',
        expect.objectContaining({ step: 'revoke-apple-tokens', status: 'failed', detail: 'revoked=0 failed=1' }),
      );
      expect(result.jobId).toBe('job_1');
      expect(result.appleSignIn).toBe('manual');
    });

    it('given the revoke step throws, should record it failed and still queue the erasure', async () => {
      vi.mocked(revokeAndDiscardAppleTokens).mockRejectedValue(new Error('db down'));

      const result = await lodgeAndEnqueueErasure({ ...baseInput, subjectAppleLinked: true });

      expect(repo.appendStepResult).toHaveBeenCalledWith(
        'dsr_1',
        expect.objectContaining({ step: 'revoke-apple-tokens', status: 'failed', detail: 'db down' }),
      );
      expect(enqueueAccountErasure).toHaveBeenCalled();
      expect(result.appleSignIn).toBe('manual');
    });

    it('given an Apple-linked user with no stored token, should record skipped and ask for the manual steps', async () => {
      const result = await lodgeAndEnqueueErasure({ ...baseInput, subjectAppleLinked: true });

      expect(repo.appendStepResult).toHaveBeenCalledWith(
        'dsr_1',
        expect.objectContaining({ step: 'revoke-apple-tokens', status: 'skipped' }),
      );
      expect(result.appleSignIn).toBe('manual');
    });

    it('given revocation succeeded but recording the step throws, should not record a contradictory failed step and still report revoked', async () => {
      vi.mocked(revokeAndDiscardAppleTokens).mockResolvedValue({ hadTokens: true, revoked: 1, failed: 0, unconfigured: false });
      repo.appendStepResult.mockImplementation(async (_id, result) => {
        if (result.step === 'revoke-apple-tokens') throw new Error('db blip');
      });

      const result = await lodgeAndEnqueueErasure({ ...baseInput, subjectAppleLinked: true });

      const appleSteps = repo.appendStepResult.mock.calls.filter(([, r]) => r.step === 'revoke-apple-tokens');
      expect(appleSteps).toHaveLength(1);
      expect(result.appleSignIn).toBe('revoked');
    });

    it('given stored tokens but no signing key, should record the step failed (the Apple authorization is still live) and ask for the manual steps', async () => {
      vi.mocked(revokeAndDiscardAppleTokens).mockResolvedValue({ hadTokens: true, revoked: 0, failed: 0, unconfigured: true });

      const result = await lodgeAndEnqueueErasure({ ...baseInput, subjectAppleLinked: true });

      expect(repo.appendStepResult).toHaveBeenCalledWith(
        'dsr_1',
        expect.objectContaining({ step: 'revoke-apple-tokens', status: 'failed', detail: expect.stringContaining('not configured') }),
      );
      expect(result.appleSignIn).toBe('manual');
    });
  });
});
