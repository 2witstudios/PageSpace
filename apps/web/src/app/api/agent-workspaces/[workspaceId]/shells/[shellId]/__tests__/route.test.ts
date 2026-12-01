// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockAuthenticateRequest,
  mockAuditRequest,
  mockCheckSessionEndAccess,
  mockCheckLocalShellCloseAccess,
  mockKillShellById,
  mockResolveShellById,
} = vi.hoisted(() => ({
  mockAuthenticateRequest: vi.fn(),
  mockAuditRequest: vi.fn(),
  mockCheckSessionEndAccess: vi.fn(),
  mockCheckLocalShellCloseAccess: vi.fn(),
  mockKillShellById: vi.fn(),
  mockResolveShellById: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: (...args: unknown[]) => mockAuthenticateRequest(...args),
  isAuthError: (result: unknown) => result != null && typeof result === 'object' && 'error' in result,
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({
  auditRequest: (...args: unknown[]) => mockAuditRequest(...args),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { api: { error: vi.fn(), warn: vi.fn() } },
}));
vi.mock('@/lib/agent-workspaces/agent-workspaces-runtime', () => ({
  checkSessionEndAccess: (...args: unknown[]) => mockCheckSessionEndAccess(...args),
  checkLocalShellCloseAccess: (...args: unknown[]) => mockCheckLocalShellCloseAccess(...args),
}));
vi.mock('@/lib/agent-workspaces/workspace-shells-runtime', () => ({
  killShellById: (...args: unknown[]) => mockKillShellById(...args),
  resolveShellById: (...args: unknown[]) => mockResolveShellById(...args),
}));

import { DELETE } from '../route';

const AUTH_USER = { userId: 'user-1', role: 'admin' };
const SESSION_ID = 'conv-1';
const SHELL_ID = 'shell-row-1';
const SHELL = { shellId: SHELL_ID, workspaceId: SESSION_ID, ownerId: 'user-1', name: 'shell-1', agentType: 'shell', command: null, createdAt: 'x' };

const del = (workspaceId = SESSION_ID, shellId = SHELL_ID) =>
  DELETE(new Request(`http://localhost/api/agent-workspaces/${workspaceId}/shells/${shellId}`, { method: 'DELETE' }), {
    params: Promise.resolve({ workspaceId, shellId }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockAuthenticateRequest.mockResolvedValue(AUTH_USER);
  mockResolveShellById.mockResolvedValue({ ok: true, shell: SHELL, cwd: '/workspace', spriteExecId: null });
  mockCheckSessionEndAccess.mockResolvedValue({ allowed: true });
  mockCheckLocalShellCloseAccess.mockResolvedValue({ allowed: true });
  mockKillShellById.mockResolvedValue({ ok: true, killed: true });
});

describe('DELETE /api/agent-workspaces/[workspaceId]/shells/[shellId]', () => {
  it('should kill the shell and report it', async () => {
    const response = await del();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, killed: true });
    // Addressed by shell AND by the acting human: the kill takes the shell's
    // pane with it through the membership funnel, which never takes a caller's
    // word for who is acting (#2462).
    expect(mockKillShellById).toHaveBeenCalledWith({ shellId: SHELL_ID, actor: expect.objectContaining({ userId: 'user-1' }) });
  });

  it('given a shell that is already gone, should 404 — which the client treats as success', async () => {
    mockResolveShellById.mockResolvedValue({ ok: false, reason: 'not_found' });
    const response = await del();
    expect(response.status).toBe(404);
    expect(mockKillShellById).not.toHaveBeenCalled();
  });

  it('given a shell under a DIFFERENT session than the URL claims, should 404 without leaking the pairing', async () => {
    mockResolveShellById.mockResolvedValue({
      ok: true,
      shell: { ...SHELL, workspaceId: 'someone-elses-session' },
      cwd: '/workspace',
      spriteExecId: null,
    });
    const response = await del();
    expect(response.status).toBe(404);
    expect(mockKillShellById).not.toHaveBeenCalled();
    expect(mockCheckSessionEndAccess).not.toHaveBeenCalled();
  });

  it('should authorize against the shell\'s OWN session with the END check (no capability gate)', async () => {
    await del();
    expect(mockCheckSessionEndAccess).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }), SESSION_ID);
  });

  it('given a denial, should 404 (SAME as not-found, review #2261/5), audit it, and kill nothing', async () => {
    mockCheckSessionEndAccess.mockResolvedValue({ allowed: false, reason: 'not_shared' });
    const response = await del();
    expect(response.status).toBe(404);
    expect(mockKillShellById).not.toHaveBeenCalled();
    expect(mockAuditRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ eventType: 'authz.access.denied' }),
    );
  });

  it('given a kill that could not be confirmed, should 502 so the caller retries (row kept)', async () => {
    mockKillShellById.mockResolvedValue({ ok: false, reason: 'error' });
    const response = await del();
    expect(response.status).toBe(502);
  });

  /**
   * 502 means "upstream hiccup, try again". A substrate with no
   * interactive-stream surface (a local environment) has no shell process and
   * never will, so a retry can never succeed — the status has to say something
   * a client can act on correctly.
   */
  it('given an environment with NO terminal support, should 409 rather than 502 — the refusal is permanent', async () => {
    mockKillShellById.mockResolvedValue({ ok: false, reason: 'unsupported' });

    const response = await del();

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(
      expect.objectContaining({ reason: 'unsupported', error: expect.stringContaining('does not support terminal sessions') }),
    );
  });

  it('given a shell on someone else\'s own computer (a local environment), should refuse a drive admin with session-end access — the same 404 — and kill nothing', async () => {
    mockCheckLocalShellCloseAccess.mockResolvedValue({ allowed: false });
    const response = await del();
    expect(response.status).toBe(404);
    expect(mockCheckLocalShellCloseAccess).toHaveBeenCalledWith({ workspaceId: SESSION_ID, requesterId: 'user-1' });
    expect(mockKillShellById).not.toHaveBeenCalled();
  });
});
