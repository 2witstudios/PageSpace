import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AdminValidationResult } from '@/lib/auth/admin-role';

vi.mock('@pagespace/lib/auth/session-service', () => ({
  sessionService: {
    validateSession: vi.fn(),
  },
}));

vi.mock('@/lib/auth/admin-role', () => ({
  validateAdminAccess: vi.fn(),
}));

vi.mock('@/lib/auth/csrf-validation', () => ({
  validateCSRF: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/stripe/client', () => ({
  stripe: {
    customers: {
      del: vi.fn(),
    },
  },
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    api: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
    auth: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  },
}));

vi.mock('@pagespace/lib/repositories/account-repository', () => ({
  accountRepository: {
    findById: vi.fn(),
    getOwnedDrives: vi.fn().mockResolvedValue([]),
    getOwnedOrganizationNames: vi.fn().mockResolvedValue([]),
    getDriveMemberCount: vi.fn().mockResolvedValue(0),
    deleteDrive: vi.fn(),
    deleteUser: vi.fn(),
    checkAndDeleteSoloDrives: vi.fn().mockResolvedValue({ multiMemberDriveNames: [] }),
  },
}));
vi.mock('@pagespace/lib/services/drive-site-removal-client', () => ({ removeDriveSitesViaWeb: vi.fn().mockResolvedValue(undefined) }));

vi.mock('@pagespace/lib/repositories/activity-log-repository', () => ({
  activityLogRepository: {
    anonymizeForUser: vi.fn().mockResolvedValue({ success: true, count: 0 }),
  },
}));

vi.mock('@pagespace/lib/audit/audit-log', () => ({
  auditRequest: vi.fn(),
}));

vi.mock('@pagespace/lib/compliance/erasure/revoke-integration-tokens', () => ({
  revokeUserIntegrationTokens: vi.fn().mockResolvedValue({ revoked: 0, failed: 0 }),
}));

vi.mock('@pagespace/lib/auth/apple/revoke-apple-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/auth/apple/revoke-apple-tokens')>()),
  revokeAndDiscardAppleTokens: vi.fn().mockResolvedValue({ hadTokens: false, revoked: 0, failed: 0, unconfigured: false }),
}));

vi.mock('@pagespace/lib/logging/ai-usage-purge', () => ({
  deleteAiUsageLogsForUser: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@pagespace/lib/logging/monitoring-purge', () => ({
  deleteMonitoringDataForUser: vi.fn().mockResolvedValue({ systemLogs: 0, apiMetrics: 0, errorLogs: 0, userActivities: 0 }),
}));

vi.mock('@pagespace/lib/deployment-mode', () => ({
  isCloud: vi.fn().mockReturnValue(false),
  isOnPrem: vi.fn().mockReturnValue(false),
}));

vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({
  getActorInfo: vi.fn().mockResolvedValue({ email: 'admin@example.com', displayName: 'Admin' }),
  logUserActivity: vi.fn(),
}));

vi.mock('@pagespace/lib/compliance/anonymize', async () => {
  const { createHash } = await import('crypto');
  return {
    createAnonymizedActorEmail: (userId: string) => {
      const hash = createHash('sha256').update(userId).digest('hex').slice(0, 12);
      return `deleted_user_${hash}`;
    },
  };
});

import { DELETE } from '../route';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { validateAdminAccess } from '@/lib/auth/admin-role';
import { validateCSRF } from '@/lib/auth/csrf-validation';
import { accountRepository } from '@pagespace/lib/repositories/account-repository';
import { activityLogRepository } from '@pagespace/lib/repositories/activity-log-repository';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { revokeUserIntegrationTokens } from '@pagespace/lib/compliance/erasure/revoke-integration-tokens';
import { revokeAndDiscardAppleTokens } from '@pagespace/lib/auth/apple/revoke-apple-tokens';
import { logUserActivity } from '@pagespace/lib/monitoring/activity-logger';
import { deleteAiUsageLogsForUser } from '@pagespace/lib/logging/ai-usage-purge';
import { deleteMonitoringDataForUser } from '@pagespace/lib/logging/monitoring-purge';
import { isCloud } from '@pagespace/lib/deployment-mode';
import { stripe } from '@/lib/stripe/client';

const mockValidateSession = vi.mocked(sessionService.validateSession);
const mockAdminValidation = vi.mocked(validateAdminAccess);
const mockFindById = vi.mocked(accountRepository.findById);

const FAKE_COOKIE = 'admin_session=ps_sess_faketoken';

function mockAdminAuth(adminId = 'admin-123') {
  mockValidateSession.mockResolvedValue({
    userId: adminId,
    userRole: 'admin' as const,
    tokenVersion: 1,
    adminRoleVersion: 0,
    sessionId: 'sess-abc',
  } as Awaited<ReturnType<typeof sessionService.validateSession>>);
  const validResult: AdminValidationResult = { isValid: true, actualAdminRoleVersion: 0 };
  mockAdminValidation.mockResolvedValue(validResult);
  vi.mocked(validateCSRF).mockResolvedValue(null);
}

function mockAuthDenied() {
  mockValidateSession.mockResolvedValue(null);
}

describe('/api/admin/users/[userId]/data', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isCloud).mockReturnValue(false);
    vi.mocked(revokeUserIntegrationTokens).mockResolvedValue({ revoked: 0, failed: 0 });
    vi.mocked(stripe.customers.del).mockResolvedValue({} as never);
    vi.mocked(accountRepository.checkAndDeleteSoloDrives).mockResolvedValue({ multiMemberDriveNames: [] });
    vi.mocked(accountRepository.getOwnedOrganizationNames).mockResolvedValue([]);
  });

  it('DELETE_withValidAdmin_anonymizesAndDeletesUserData', async () => {
    mockAdminAuth();
    mockFindById.mockResolvedValue({
      id: 'user-1',
      email: 'target@example.com',
      image: null,
      stripeCustomerId: null,
      appleId: null,
    });

    const request = new Request('http://localhost/api/admin/users/user-1/data', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
      body: JSON.stringify({ reason: 'DSAR deletion request' }),
    });

    const context = { params: Promise.resolve({ userId: 'user-1' }) };
    const response = await DELETE(request, context);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.message).toBe('User data deleted and anonymized');
    expect(logUserActivity).toHaveBeenCalledWith(
      'admin-123',
      'account_delete',
      { targetUserId: 'user-1', targetUserEmail: 'tar***@example.com' },
      { email: 'admin@example.com', displayName: 'Admin' }
    );
    expect(activityLogRepository.anonymizeForUser).toHaveBeenCalledWith('user-1', 'deleted_user_c6c289e49e9c');
    expect(deleteAiUsageLogsForUser).toHaveBeenCalledWith('user-1');
    expect(deleteMonitoringDataForUser).toHaveBeenCalledWith('user-1');
    expect(accountRepository.deleteUser).toHaveBeenCalledWith('user-1');
  });

  it('DELETE_withoutReason_returns400', async () => {
    mockAdminAuth();
    mockFindById.mockResolvedValue({
      id: 'user-1',
      email: 'target@example.com',
      image: null,
      stripeCustomerId: null,
      appleId: null,
    });

    for (const body of [undefined, JSON.stringify({}), JSON.stringify({ reason: '   ' })]) {
      const request = new Request('http://localhost/api/admin/users/user-1/data', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
        body,
      });

      const context = { params: Promise.resolve({ userId: 'user-1' }) };
      const response = await DELETE(request, context);
      const responseBody = await response.json();

      expect(response.status).toBe(400);
      expect(responseBody.error).toContain('reason is required');
    }

    expect(accountRepository.deleteUser).not.toHaveBeenCalled();
  });

  it('DELETE_recordsReasonInAuditTrail', async () => {
    mockAdminAuth();
    mockFindById.mockResolvedValue({
      id: 'user-1',
      email: 'target@example.com',
      image: null,
      stripeCustomerId: null,
      appleId: null,
    });

    const request = new Request('http://localhost/api/admin/users/user-1/data', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
      body: JSON.stringify({ reason: 'DSAR ticket #42' }),
    });

    const context = { params: Promise.resolve({ userId: 'user-1' }) };
    await DELETE(request, context);

    expect(auditRequest).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({
        eventType: 'data.delete',
        details: expect.objectContaining({ reason: 'DSAR ticket #42' }),
      })
    );
  });

  it('DELETE_adminCannotDeleteSelf_returns400', async () => {
    mockAdminAuth('admin-123');
    mockFindById.mockResolvedValue({
      id: 'admin-123',
      email: 'admin@example.com',
      image: null,
      stripeCustomerId: null,
      appleId: null,
    });

    const request = new Request('http://localhost/api/admin/users/admin-123/data', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
      body: JSON.stringify({ reason: 'Self-deletion' }),
    });

    const context = { params: Promise.resolve({ userId: 'admin-123' }) };
    const response = await DELETE(request, context);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toContain('Cannot delete your own account');
  });

  it('DELETE_nonexistentUser_returns404', async () => {
    mockAdminAuth();
    mockFindById.mockResolvedValue(null);

    const request = new Request('http://localhost/api/admin/users/nonexistent/data', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
      body: JSON.stringify({ reason: 'Test' }),
    });

    const context = { params: Promise.resolve({ userId: 'nonexistent' }) };
    const response = await DELETE(request, context);

    expect(response.status).toBe(404);
  });

  it('DELETE_withoutAuth_returns403', async () => {
    mockAuthDenied();

    const request = new Request('http://localhost/api/admin/users/user-1/data', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
      body: JSON.stringify({ reason: 'Test' }),
    });

    const context = { params: Promise.resolve({ userId: 'user-1' }) };
    const response = await DELETE(request, context);

    expect(response.status).toBe(403);
  });

  it('DELETE_successfulDeletion_logsSecurityAudit', async () => {
    mockAdminAuth();
    mockFindById.mockResolvedValue({
      id: 'user-1',
      email: 'target@example.com',
      image: null,
      stripeCustomerId: null,
      appleId: null,
    });

    const request = new Request('http://localhost/api/admin/users/user-1/data', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
      body: JSON.stringify({ reason: 'DSAR deletion request' }),
    });

    const context = { params: Promise.resolve({ userId: 'user-1' }) };
    await DELETE(request, context);

    expect(auditRequest).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({
        eventType: 'data.delete',
        userId: 'admin-123',
        resourceType: 'user',
        resourceId: 'user-1',
        details: expect.objectContaining({
          source: 'admin',
          operation: 'dsar-deletion',
        }),
      })
    );
  });

  it('ORG-6 (partial) DELETE of an org Owner returns 400 before deleting any drive or data', async () => {
    mockAdminAuth();
    mockFindById.mockResolvedValue({
      id: 'user-1',
      email: 'target@example.com',
      image: null,
      stripeCustomerId: null,
      appleId: null,
    });
    vi.mocked(accountRepository.getOwnedOrganizationNames).mockResolvedValue(['Northwind Labs']);

    const request = new Request('http://localhost/api/admin/users/user-1/data', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
      body: JSON.stringify({ reason: 'Test' }),
    });

    const response = await DELETE(request, { params: Promise.resolve({ userId: 'user-1' }) });
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.ownedOrganizations).toEqual(['Northwind Labs']);
    expect(accountRepository.checkAndDeleteSoloDrives).not.toHaveBeenCalled();
    expect(accountRepository.deleteUser).not.toHaveBeenCalled();
  });

  it('DELETE_withMultiMemberDrives_returns400', async () => {
    mockAdminAuth();
    mockFindById.mockResolvedValue({
      id: 'user-1',
      email: 'target@example.com',
      image: null,
      stripeCustomerId: null,
      appleId: null,
    });
    vi.mocked(accountRepository.checkAndDeleteSoloDrives).mockResolvedValue({
      multiMemberDriveNames: ['Shared Drive'],
    });

    const request = new Request('http://localhost/api/admin/users/user-1/data', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
      body: JSON.stringify({ reason: 'Test' }),
    });

    const context = { params: Promise.resolve({ userId: 'user-1' }) };
    const response = await DELETE(request, context);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toContain('Transfer ownership first');
    expect(body.multiMemberDrives).toContain('Shared Drive');
  });

  describe('oauth token revocation (#911)', () => {
    it('given_activeOAuthConnections_shouldRevokeTokensBeforeUserDeletion', async () => {
      mockAdminAuth();
      mockFindById.mockResolvedValue({
        id: 'user-1',
        email: 'target@example.com',
        image: null,
        stripeCustomerId: null,
        appleId: null,
      });

      const callOrder: string[] = [];
      vi.mocked(revokeUserIntegrationTokens).mockImplementation(async () => {
        callOrder.push('revoke');
        return { revoked: 2, failed: 0 };
      });
      vi.mocked(accountRepository.deleteUser).mockImplementation(async () => {
        callOrder.push('deleteUser');
      });

      const request = new Request('http://localhost/api/admin/users/user-1/data', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
        body: JSON.stringify({ reason: 'DSAR' }),
      });

      await DELETE(request, { params: Promise.resolve({ userId: 'user-1' }) });

      expect(callOrder.indexOf('revoke')).toBeLessThan(callOrder.indexOf('deleteUser'));
    });

    it('given_oauthRevocationFailure_shouldLogErrorButNotBlockDeletion', async () => {
      mockAdminAuth();
      mockFindById.mockResolvedValue({
        id: 'user-1',
        email: 'target@example.com',
        image: null,
        stripeCustomerId: null,
        appleId: null,
      });
      vi.mocked(revokeUserIntegrationTokens).mockRejectedValue(new Error('DB connection lost'));

      const request = new Request('http://localhost/api/admin/users/user-1/data', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
        body: JSON.stringify({ reason: 'DSAR' }),
      });

      const response = await DELETE(request, { params: Promise.resolve({ userId: 'user-1' }) });

      expect(response.status).toBe(200);
      expect(accountRepository.deleteUser).toHaveBeenCalledWith('user-1');
    });
  });

  describe('Sign in with Apple token revocation (Guideline 5.1.1(v))', () => {
    const deleteRequest = () =>
      new Request('http://localhost/api/admin/users/user-1/data', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
        body: JSON.stringify({ reason: 'DSAR' }),
      });

    beforeEach(() => {
      mockAdminAuth();
      mockFindById.mockResolvedValue({
        id: 'user-1',
        email: 'target@example.com',
        image: null,
        stripeCustomerId: null,
        appleId: 'apple-sub-1',
      });
    });

    it('given_storedAppleTokens_shouldRevokeAndDiscardThemBeforeUserDeletion', async () => {
      const callOrder: string[] = [];
      vi.mocked(revokeAndDiscardAppleTokens).mockImplementation(async () => {
        callOrder.push('revokeApple');
        return { hadTokens: true, revoked: 1, failed: 0, unconfigured: false };
      });
      vi.mocked(accountRepository.deleteUser).mockImplementation(async () => {
        callOrder.push('deleteUser');
      });

      await DELETE(deleteRequest(), { params: Promise.resolve({ userId: 'user-1' }) });

      expect(revokeAndDiscardAppleTokens).toHaveBeenCalledWith('user-1');
      expect(callOrder).toEqual(['revokeApple', 'deleteUser']);
    });

    it('given_appleTokensNotRevoked_shouldTellTheAdminTheUserMustStopUsingSignInWithApple', async () => {
      vi.mocked(revokeAndDiscardAppleTokens).mockResolvedValue({ hadTokens: true, revoked: 0, failed: 0, unconfigured: true });

      const response = await DELETE(deleteRequest(), { params: Promise.resolve({ userId: 'user-1' }) });
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.appleSignIn).toBe('manual');
    });

    it('given_appleTokensNotRevoked_shouldRecordTheManualFollowupInTheAuditLog', async () => {
      vi.mocked(revokeAndDiscardAppleTokens).mockResolvedValue({ hadTokens: true, revoked: 0, failed: 1, unconfigured: false });

      await DELETE(deleteRequest(), { params: Promise.resolve({ userId: 'user-1' }) });

      expect(auditRequest).toHaveBeenCalledWith(
        expect.any(Request),
        expect.objectContaining({
          eventType: 'data.delete',
          resourceType: 'user',
          resourceId: 'user-1',
          details: expect.objectContaining({ operation: 'apple_sign_in_manual_followup', subjectUserId: 'user-1' }),
        }),
      );
    });

    it('given_appleTokensRevoked_shouldNotRecordAManualFollowup', async () => {
      vi.mocked(revokeAndDiscardAppleTokens).mockResolvedValue({ hadTokens: true, revoked: 1, failed: 0, unconfigured: false });

      await DELETE(deleteRequest(), { params: Promise.resolve({ userId: 'user-1' }) });

      const followups = vi.mocked(auditRequest).mock.calls.filter(
        ([, event]) => (event.details as { operation?: string } | undefined)?.operation === 'apple_sign_in_manual_followup',
      );
      expect(followups).toHaveLength(0);
    });

    it('given_appleRevocationThrows_shouldLogErrorButNotBlockDeletion', async () => {
      vi.mocked(revokeAndDiscardAppleTokens).mockRejectedValue(new Error('DB connection lost'));

      const response = await DELETE(deleteRequest(), { params: Promise.resolve({ userId: 'user-1' }) });

      expect(response.status).toBe(200);
      expect(accountRepository.deleteUser).toHaveBeenCalledWith('user-1');
    });
  });

  describe('stripe customer deletion (#910)', () => {
    it('given_cloudDeploymentWithStripeCustomer_shouldDeleteStripeCustomerAfterUserDeletion', async () => {
      mockAdminAuth();
      mockFindById.mockResolvedValue({
        id: 'user-1',
        email: 'target@example.com',
        image: null,
        stripeCustomerId: 'cus_abc123',
        appleId: null,
      });
      vi.mocked(isCloud).mockReturnValue(true);

      const callOrder: string[] = [];
      vi.mocked(accountRepository.deleteUser).mockImplementation(async () => {
        callOrder.push('deleteUser');
      });
      vi.mocked(stripe.customers.del).mockImplementation(async () => {
        callOrder.push('stripeDelete');
        return {} as never;
      });

      const request = new Request('http://localhost/api/admin/users/user-1/data', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
        body: JSON.stringify({ reason: 'DSAR' }),
      });

      await DELETE(request, { params: Promise.resolve({ userId: 'user-1' }) });

      expect(stripe.customers.del).toHaveBeenCalledWith('cus_abc123');
      expect(callOrder.indexOf('deleteUser')).toBeLessThan(callOrder.indexOf('stripeDelete'));
    });

    it('given_nonCloudDeployment_shouldNotCallStripeEvenWithStripeCustomerId', async () => {
      mockAdminAuth();
      mockFindById.mockResolvedValue({
        id: 'user-1',
        email: 'target@example.com',
        image: null,
        stripeCustomerId: 'cus_abc123',
        appleId: null,
      });
      vi.mocked(isCloud).mockReturnValue(false);

      const request = new Request('http://localhost/api/admin/users/user-1/data', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
        body: JSON.stringify({ reason: 'DSAR' }),
      });

      await DELETE(request, { params: Promise.resolve({ userId: 'user-1' }) });

      expect(stripe.customers.del).not.toHaveBeenCalled();
    });

    it('given_stripeApiFailure_shouldLogErrorButNotBlockDeletion', async () => {
      mockAdminAuth();
      mockFindById.mockResolvedValue({
        id: 'user-1',
        email: 'target@example.com',
        image: null,
        stripeCustomerId: 'cus_abc123',
        appleId: null,
      });
      vi.mocked(isCloud).mockReturnValue(true);
      vi.mocked(stripe.customers.del).mockRejectedValue(new Error('Stripe API unavailable'));

      const request = new Request('http://localhost/api/admin/users/user-1/data', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', cookie: FAKE_COOKIE },
        body: JSON.stringify({ reason: 'DSAR' }),
      });

      const response = await DELETE(request, { params: Promise.resolve({ userId: 'user-1' }) });

      expect(response.status).toBe(200);
      expect(accountRepository.deleteUser).toHaveBeenCalledWith('user-1');
    });
  });
});
