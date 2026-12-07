/**
 * GA wave 2, leaf 6 — the owner's click. Contract tests at the runtime seam:
 * Allow re-issues the IDENTICAL frame under the same principal with a
 * server-signed approvalIntent; the clicker must be the env's owner (a drive
 * admin is 403); after the challenge TTL the answer is approval_expired.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/drive-envs/assistant-environment-policy', async (real) => ({
  ...(await real<typeof import('@/lib/drive-envs/assistant-environment-policy')>()),
  canAssistantUseLocalEnvironment: vi.fn(),
}));
import { canAssistantUseLocalEnvironment } from '@/lib/drive-envs/assistant-environment-policy';

vi.mock('@pagespace/lib/audit/audit-log', () => ({ audit: vi.fn(), auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { api: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }, logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } }));
vi.mock('@pagespace/lib/services/drive-envs/local-envs-enabled', () => ({ isLocalEnvsEnabled: vi.fn(() => true) }));
vi.mock('@/lib/auth', () => ({ authenticateRequestWithOptions: vi.fn(), isAuthError: vi.fn(() => false) }));
vi.mock('@/lib/drive-envs/drive-envs-runtime', () => ({ getDriveEnvStore: vi.fn(), rememberEnvApproval: vi.fn(async () => null), getApprovalMirrorStore: vi.fn(), markEnvApprovalRevoked: vi.fn(async () => null), markEnvApprovalAcknowledged: vi.fn(async () => null) }));
vi.mock('@/lib/env-bridge/revoke', () => ({ revokeLocalEnvApproval: vi.fn() }));
vi.mock('@/lib/auth/permissions', () => ({ isPrincipalDriveOwnerOrAdmin: vi.fn(async () => true) }));
vi.mock('@/lib/env-bridge/bridge-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env-bridge/bridge-client')>();
  return { ...actual, getEnvBridgeClient: vi.fn() };
});

import { GET, POST, DELETE } from '../[challengeId]/route';
import { revokeLocalEnvApproval } from '@/lib/env-bridge/revoke';
import { getApprovalMirrorStore, markEnvApprovalAcknowledged, markEnvApprovalRevoked, rememberEnvApproval } from '@/lib/drive-envs/drive-envs-runtime';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { APPROVAL_UNPROVEN_MESSAGE, ENV_APPROVAL_READ_MAX_BASE64_CHARS, ENV_APPROVAL_STDERR_MAX_CHARS, ENV_APPROVAL_STDOUT_MAX_CHARS, requestEnvApprovalOutputSchema } from '@/lib/ai/tools/env-approval-tools';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import { authenticateRequestWithOptions } from '@/lib/auth';
import { getDriveEnvStore } from '@/lib/drive-envs/drive-envs-runtime';
import { EnvBridgeError, getEnvBridgeClient } from '@/lib/env-bridge/bridge-client';
import { getPendingApprovalStore, resetPendingApprovalStoreForTesting, type PendingEnvApproval } from '@/lib/env-bridge/pending-approvals';

const OWNER = 'user_owner';
const ADMIN = 'user_admin';
const ENV = 'env_1';
const NOW = Date.parse('2026-09-09T12:00:00.000Z');

const FRAME = { type: 'grant_exec' as const, cmd: 'sh', args: ['-c', 'git status'], cwd: '/home/o/proj', env: { CI: '1' } };
const PRINCIPAL = { userId: OWNER, sessionId: 'sess_1', conversationId: 'conv_1' };
const REQUEST = { op: 'exec' as const, cmd: 'sh', args: ['-c', 'git status'], cwd: '/home/o/proj', paths: [], env: { CI: '1' }, timeoutMs: 120_000, maxBytes: 1_048_576, clamped: false };

function pendingEntry(over: Partial<PendingEnvApproval> = {}): PendingEnvApproval {
  return { challengeId: 'ch_1', envId: ENV, frame: FRAME, principal: PRINCIPAL, expiresAt: NOW + 30_000, pending: { challengeId: 'ch_1', expiresAt: NOW + 30_000, request: REQUEST, coverage: 'command' }, createdAt: NOW, ...over };
}

const ctx = (challengeId = 'ch_1') => ({ params: Promise.resolve({ challengeId }) });
const post = (body: unknown, challengeId = 'ch_1') => POST(new Request(`http://localhost/api/env-bridge/approvals/${challengeId}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), ctx(challengeId));
const get = (challengeId = 'ch_1') => GET(new Request(`http://localhost/api/env-bridge/approvals/${challengeId}`), ctx(challengeId));
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;

let sendGrant: ReturnType<typeof vi.fn>;
type Sibling = { envId: string; ownerId: string; revokedAt: Date | null; accessLevel: 'files_only' | 'ask_me' | 'full_access' | null; effectiveAccessLevel: 'files_only' | 'ask_me' | 'full_access' | null };
let sibling: Sibling | null;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isLocalEnvsEnabled).mockReturnValue(true);
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetPendingApprovalStoreForTesting();
  sibling = { envId: ENV, ownerId: OWNER, revokedAt: null, accessLevel: 'ask_me', effectiveAccessLevel: null };
  vi.mocked(getDriveEnvStore).mockResolvedValue({ findLocalByEnvId: vi.fn(async () => sibling) } as never);
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: OWNER } as never);
  sendGrant = vi.fn(async () => ({ type: 'exec_result', grantId: 'g_click', exitCode: 0, stdoutB64: Buffer.from('On branch main').toString('base64'), stderrB64: '', truncated: false, remembered: true, sig: 'c2ln' }));
  vi.mocked(getEnvBridgeClient).mockReturnValue({ sendGrant } as never);
  getPendingApprovalStore().remember(pendingEntry(), NOW);
});

describe('GET — the owner sees the frozen request verbatim', () => {
  it('given the owner, should answer the frozen request, principal and expiry exactly as the machine signed them', async () => {
    const r = await get();
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({
      challengeId: 'ch_1',
      envId: ENV,
      principal: PRINCIPAL,
      expiresAt: NOW + 30_000,
      request: REQUEST,
      // `chat` (LEN-3) remembers the answer for this one conversation.
      scopes: ['once', 'chat', 'session', '30d', 'until_revoked'],
      // What an approval would cover, in the machine's own word (LEN-3, LEN-4), and the computer's level (LEN-7, LEN-8) — passed through untouched.
      coverage: 'command',
      accessLevel: 'ask_me',
      effectiveAccessLevel: null,
    });
  });

  it('LEN-1 / LEN-2: the question carries NOTHING about passkeys — no options, no challenges, no credentials — whatever the machine once pinned', async () => {
    const body = await json(await get());
    expect(body).not.toHaveProperty('webauthn');
    expect(JSON.stringify(body)).not.toMatch(/passkey|webauthn|credential/i);
  });

  it('LEN-3: the question carries the machine\'s own word for what an approval covers and why it asks, even at Full access (LEN-9)', async () => {
    sibling = { ...sibling!, accessLevel: 'full_access', effectiveAccessLevel: 'full_access' };
    resetPendingApprovalStoreForTesting();
    getPendingApprovalStore().remember(pendingEntry({ pending: { challengeId: 'ch_1', expiresAt: NOW + 30_000, request: REQUEST, coverage: 'never', alwaysAsk: 'delete_home' } }), NOW);
    const body = await json(await get());
    expect(body).toMatchObject({ coverage: 'never', alwaysAsk: 'delete_home', accessLevel: 'full_access', effectiveAccessLevel: 'full_access' });
  });

  it('given a pending WRITE, should pass the machine\'s per-file findings through verbatim so the card can say which file and why (A7)', async () => {
    const files = [
      { path: '/home/o/proj/src/a.ts', mode: null, bytes: 3, reason: null },
      { path: '/home/o/proj/.git/hooks/pre-commit', mode: 0o755, bytes: 12, reason: 'vcs_metadata' as const },
    ];
    const writeRequest = { op: 'fs_write' as const, cwd: '/home/o/proj', paths: files.map((file) => file.path), writeModes: [null, 0o755], env: {}, timeoutMs: 120_000, maxBytes: 1_048_576, clamped: false };
    resetPendingApprovalStoreForTesting();
    getPendingApprovalStore().remember(pendingEntry({ pending: { challengeId: 'ch_1', expiresAt: NOW + 30_000, request: writeRequest, files } }), NOW);
    const body = await json(await get());
    expect(body.request).toEqual(writeRequest);
    expect(body.files).toEqual(files);
  });

  it('given a pending EXEC, should not invent a files key', async () => {
    expect(await json(await get())).not.toHaveProperty('files');
  });

  it('given a drive ADMIN who is not the env owner, should refuse 403 not_owner and audit (D-6)', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: ADMIN } as never);
    const r = await get();
    expect(r.status).toBe(403);
    expect(await json(r)).toMatchObject({ outcome: 'not_owner', ownerId: OWNER });
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'authz.access.denied', userId: ADMIN, resourceId: ENV }));
  });

  it('given an unknown id, should answer 410 approval_expired', async () => {
    expect((await get('ch_nope')).status).toBe(410);
  });

  it('given LOCAL_ENVS_ENABLED off, should 404 and touch nothing', async () => {
    vi.mocked(isLocalEnvsEnabled).mockReturnValue(false);
    expect((await get()).status).toBe(404);
    expect(authenticateRequestWithOptions).not.toHaveBeenCalled();
  });
});

describe('POST allow — the click re-issues a grant over IDENTICAL args carrying a server-signed approvalIntent', () => {
  it('reauthorizes the recorded assistant conversation against the frozen environment before Allow', async () => {
    resetPendingApprovalStoreForTesting();
    getPendingApprovalStore().remember(pendingEntry({ assistant: true }), NOW);
    vi.mocked(canAssistantUseLocalEnvironment).mockResolvedValueOnce(false);

    const denied = await post({ decision: 'allow', scope: 'once' });
    expect(denied.status).toBe(403);
    expect(canAssistantUseLocalEnvironment).toHaveBeenCalledWith(expect.objectContaining({ userId: OWNER }), PRINCIPAL.conversationId, ENV);
    expect(sendGrant).not.toHaveBeenCalled();

    vi.mocked(canAssistantUseLocalEnvironment).mockResolvedValueOnce(true);
    expect((await post({ decision: 'allow', scope: 'once' })).status).toBe(200);
    expect(sendGrant).toHaveBeenCalledWith(expect.objectContaining({ envId: ENV, frame: FRAME, principal: PRINCIPAL, assistant: true }));
  });

  it.each([
    { found: true, contentB64: 'cHJpdmF0ZSBmaWxl', truncated: false },
    { found: true, contentB64: '', truncated: false },
    { found: false },
  ] as const)('returns the frozen Allow-once read result $found with matching bytes', async (read) => {
    const paths = ['/frozen/file.txt'];
    const frame = { type: 'grant_fs_read' as const, paths };
    const request = { ...REQUEST, op: 'fs_read' as const, cmd: undefined, args: [], paths, env: {} };
    resetPendingApprovalStoreForTesting();
    getPendingApprovalStore().remember(pendingEntry({ frame, pending: { challengeId: 'ch_1', expiresAt: NOW + 30_000, request } }), NOW);
    const contentB64 = 'contentB64' in read ? read.contentB64 : undefined;
    sendGrant.mockResolvedValue({ type: 'fs_read_result', grantId: 'g-1', found: read.found, contentB64, sig: 'c2ln' });
    const response = await post({ decision: 'allow', scope: 'once' });
    expect(response.status).toBe(200);
    expect(requestEnvApprovalOutputSchema.parse(await json(response))).toEqual({
      challengeId: 'ch_1', outcome: 'allowed', scope: 'once', read,
    });
    expect(sendGrant).toHaveBeenCalledWith({
      envId: ENV, frame, principal: PRINCIPAL, approvalIntent: { challengeId: 'ch_1', scope: 'once', expiresAt: NOW + 30_000 },
    });
    expect((await post({ decision: 'allow', scope: 'once' })).status).toBe(410);
    expect(sendGrant).toHaveBeenCalledOnce();
    if (contentB64) {
      const logs = Object.values(loggers.api).filter(vi.isMockFunction).flatMap((logger) => logger.mock.calls);
      expect(JSON.stringify([logs, vi.mocked(auditRequest).mock.calls])).not.toContain(contentB64);
    }
  });

  it('bounds an approved read to complete base64 groups and reports truncation', async () => {
    const contentB64 = 'YWFh'.repeat(ENV_APPROVAL_READ_MAX_BASE64_CHARS / 4 + 1);
    sendGrant.mockResolvedValue({ type: 'fs_read_result', grantId: 'g-1', found: true, contentB64, sig: 'c2ln' });
    const result = requestEnvApprovalOutputSchema.parse(await json(await post({ decision: 'allow', scope: 'once' })));
    expect(result.read).toEqual({
      found: true, contentB64: contentB64.slice(0, ENV_APPROVAL_READ_MAX_BASE64_CHARS), truncated: true,
    });
  });

  it('given the owner clicks Allow with a scope, should send the SAME frame under the SAME principal with approvalIntent { challengeId, scope, expiresAt } and answer the command\'s outcome', async () => {
    const r = await post({ decision: 'allow', scope: 'until_revoked' });
    expect(r.status).toBe(200);
    expect(sendGrant).toHaveBeenCalledTimes(1);
    expect(sendGrant).toHaveBeenCalledWith({ envId: ENV, frame: FRAME, principal: PRINCIPAL, approvalIntent: { challengeId: 'ch_1', scope: 'until_revoked', expiresAt: NOW + 30_000 } });
    // No assertion sent ⇒ none relayed: the ROUTE never invents one, and the machine is what refuses the unproven click.
    expect(JSON.stringify(sendGrant.mock.calls[0])).not.toContain('assertion');
    expect(await json(r)).toEqual({ challengeId: 'ch_1', outcome: 'allowed', scope: 'until_revoked', exitCode: 0, stdout: 'On branch main', stderr: '', truncated: false });
    // Spent: a second click on the same id is gone.
    expect((await post({ decision: 'allow' })).status).toBe(410);
    expect(sendGrant).toHaveBeenCalledTimes(1);
  });

  it('Codex P1 on #2583: a LARGE successful output (300 KiB stdout) is truncated to the tool output bounds so the result still validates against requestEnvApprovalOutputSchema, with truncated: true', async () => {
    const big = 'x'.repeat(300 * 1024);
    sendGrant.mockResolvedValueOnce({ type: 'exec_result', grantId: 'g', exitCode: 0, stdoutB64: Buffer.from(big).toString('base64'), stderrB64: Buffer.from('e'.repeat(60 * 1024)).toString('base64'), truncated: false, sig: 'c2ln' });
    const r = await post({ decision: 'allow' });
    expect(r.status).toBe(200);
    const body = await json(r);
    const parsed = requestEnvApprovalOutputSchema.safeParse(body);
    expect(parsed.success, JSON.stringify(parsed.success ? null : parsed.error.issues[0])).toBe(true);
    expect((body.stdout as string).length).toBe(ENV_APPROVAL_STDOUT_MAX_CHARS);
    expect((body.stderr as string).length).toBe(ENV_APPROVAL_STDERR_MAX_CHARS);
    expect(body.truncated).toBe(true);
    // Under the bound: untouched, and truncated stays what the machine said.
    sendGrant.mockResolvedValueOnce({ type: 'exec_result', grantId: 'g', exitCode: 0, stdoutB64: Buffer.from('small').toString('base64'), stderrB64: '', truncated: false, sig: 'c2ln' });
    resetPendingApprovalStoreForTesting();
    getPendingApprovalStore().remember(pendingEntry(), NOW);
    const small = await json(await post({ decision: 'allow' }));
    expect(small).toMatchObject({ stdout: 'small', truncated: false });
  });

  it('given no scope, should default to 30d', async () => {
    await post({ decision: 'allow' });
    expect(sendGrant).toHaveBeenCalledWith(expect.objectContaining({ approvalIntent: expect.objectContaining({ scope: '30d' }) }));
  });

  it('given the clicker is NOT drive_env_local.ownerId (a drive admin), should refuse 403, send NOTHING to the machine, keep the question pending, and audit', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: ADMIN } as never);
    const r = await post({ decision: 'allow' });
    expect(r.status).toBe(403);
    expect(await json(r)).toMatchObject({ outcome: 'not_owner', reason: 'not_owner' });
    expect(sendGrant).not.toHaveBeenCalled();
    expect(getPendingApprovalStore().size()).toBe(1);
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'authz.access.denied', userId: ADMIN }));
  });

  it('given the click arrives after the challenge TTL, should answer 410 approval_expired and send nothing — the agent must request again', async () => {
    vi.setSystemTime(NOW + 30_001);
    const r = await post({ decision: 'allow' });
    expect(r.status).toBe(410);
    expect(await json(r)).toMatchObject({ outcome: 'expired', reason: 'approval_expired' });
    expect(sendGrant).not.toHaveBeenCalled();
  });

  it('given the MACHINE answers approval_mismatch / approval_expired / any other refusal, should relay the typed outcome (never 200 allowed)', async () => {
    for (const [reason, outcome, status] of [['approval_mismatch', 'mismatch', 409], ['approval_expired', 'expired', 410], ['declined', 'failed', 409], ['desktop_permission_denied', 'failed', 409]] as const) {
      resetPendingApprovalStoreForTesting();
      getPendingApprovalStore().remember(pendingEntry(), NOW);
      sendGrant.mockResolvedValueOnce({ type: 'grant_denied', grantId: 'g', reason, sig: 'c2ln' });
      const r = await post({ decision: 'allow' });
      expect(r.status, reason).toBe(status);
      expect(await json(r)).toMatchObject({ outcome, error: reason });
    }
  });

  it('given the bridge throws (no socket, refused to sign), should answer 502 failed with the typed kind', async () => {
    sendGrant.mockRejectedValueOnce(new EnvBridgeError('not_connected', 'gone'));
    const r = await post({ decision: 'allow' });
    expect(r.status).toBe(502);
    expect(await json(r)).toMatchObject({ outcome: 'failed', error: 'not_connected' });
  });

  it('given the grant never reached the computer and the question is still live, should say it was restored and the computer was unreachable', async () => {
    sendGrant.mockRejectedValueOnce(new EnvBridgeError('not_connected', 'gone'));
    const r = await post({ decision: 'allow', scope: '30d' });
    expect(r.status).toBe(502);
    expect(await json(r)).toMatchObject({ outcome: 'failed', error: 'not_connected', restored: true, unreachable: true });
  });

  it('given the send itself failed, should say it was restored and the computer was unreachable', async () => {
    sendGrant.mockRejectedValueOnce(new EnvBridgeError('send_failed', 'socket write threw'));
    expect(await json(await post({ decision: 'allow', scope: '30d' }))).toMatchObject({ outcome: 'failed', error: 'send_failed', restored: true, unreachable: true });
  });

  it('given a failure that may come after the machine ran it, or a server-side refusal, should answer a final failed — never restored or unreachable', async () => {
    for (const kind of ['timeout', 'disconnected', 'unverified_result', 'cancelled', 'server_denied', 'paused', 'revoke_pending', 'audit_unavailable', 'signing_key_unavailable', 'ttl_too_long'] as const) {
      getPendingApprovalStore().remember(pendingEntry(), NOW);
      sendGrant.mockRejectedValueOnce(new EnvBridgeError(kind, 'nope'));
      const r = await post({ decision: 'allow', scope: '30d' });
      expect(r.status, kind).toBe(502);
      const body = await json(r);
      expect(body, kind).toMatchObject({ outcome: 'failed', error: kind });
      expect(body, kind).not.toHaveProperty('restored');
      expect(body, kind).not.toHaveProperty('unreachable');
    }
  });

  it('given the assistant lost access mid-click, should answer a final denied and not put the question back', async () => {
    sendGrant.mockRejectedValueOnce(new EnvBridgeError('assistant_access_denied', 'no'));
    const r = await post({ decision: 'allow', scope: '30d' });
    expect(r.status).toBe(403);
    expect(await json(r)).toMatchObject({ outcome: 'denied' });
    expect(getPendingApprovalStore().get('ch_1', NOW)).toBeUndefined();
  });

  it('given the grant never reached the computer and the question expired in flight, should not claim it was restored', async () => {
    sendGrant.mockImplementationOnce(async () => {
      vi.setSystemTime(NOW + 31_000);
      throw new EnvBridgeError('not_connected', 'gone');
    });
    const r = await post({ decision: 'allow', scope: '30d' });
    expect(r.status).toBe(502);
    const body = await json(r);
    expect(body).toMatchObject({ outcome: 'failed', error: 'not_connected' });
    expect(body).not.toHaveProperty('restored');
    expect(body).not.toHaveProperty('unreachable');
  });

  it('given a revoked env, should 404 and drop the pending question', async () => {
    sibling = { envId: ENV, ownerId: OWNER, revokedAt: new Date(NOW), accessLevel: 'ask_me', effectiveAccessLevel: null };
    expect((await post({ decision: 'allow' })).status).toBe(404);
    expect(getPendingApprovalStore().size()).toBe(0);
  });

  it('given a malformed body, should 400 without touching the store', async () => {
    expect((await post({ decision: 'maybe' })).status).toBe(400);
    expect((await post({ decision: 'allow', scope: 'forever' })).status).toBe(400);
    expect(getPendingApprovalStore().size()).toBe(1);
  });
});

describe('POST deny', () => {
  it('given the owner clicks Deny, should spend the question, send nothing, audit, and answer denied', async () => {
    const r = await post({ decision: 'deny' });
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ challengeId: 'ch_1', outcome: 'denied' });
    expect(sendGrant).not.toHaveBeenCalled();
    expect(getPendingApprovalStore().size()).toBe(0);
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'data.write', details: expect.objectContaining({ operation: 'deny', challengeId: 'ch_1' }) }));
  });
});

describe('GA wave 3 · leaf 5 — the MIRROR: a click that ran is recorded for visibility, never for allow', () => {
  it('given Allow with a durable scope and the machine ran it, should mirror the approval under the challenge id with the env, the clicker, the op, a readable summary, the scope and its expiry', async () => {
    const r = await post({ decision: 'allow', scope: '30d' });
    expect(r.status).toBe(200);
    expect(rememberEnvApproval).toHaveBeenCalledTimes(1);
    expect(rememberEnvApproval).toHaveBeenCalledWith(expect.objectContaining({ id: 'ch_1', envId: ENV, userId: OWNER, op: 'exec', scope: '30d', summary: "exec: sh -c git status in /home/o/proj", createdAt: new Date(NOW) }));
    const call = vi.mocked(rememberEnvApproval).mock.calls[0]![0];
    expect(call.expiresAt?.getTime()).toBe(NOW + 30 * 24 * 60 * 60 * 1000);
  });

  it('given a command that runs for a minute, should stamp the row when written but keep the expiry counted from the click — the machine stored it before it ran (CodeRabbit on #3118)', async () => {
    sendGrant.mockImplementation(async () => {
      vi.setSystemTime(NOW + 60_000);
      return { type: 'exec_result', grantId: 'g_click', exitCode: 0, stdoutB64: '', stderrB64: '', truncated: false, remembered: true, sig: 'c2ln' };
    });
    expect((await post({ decision: 'allow', scope: '30d' })).status).toBe(200);
    const call = vi.mocked(rememberEnvApproval).mock.calls[0]![0];
    expect(call.createdAt).toEqual(new Date(NOW + 60_000));
    expect(call.expiresAt?.getTime()).toBe(NOW + 30 * 24 * 60 * 60 * 1000);
  });

  it('given until_revoked, the mirror row never expires; given session, it carries no expiry but the env\'s current daemon epoch (Codex P2 #7) — its life is that process', async () => {
    await post({ decision: 'allow', scope: 'until_revoked' });
    expect(vi.mocked(rememberEnvApproval).mock.calls[0]![0]).toMatchObject({ expiresAt: null, daemonEpoch: null });
    getPendingApprovalStore().remember(pendingEntry(), NOW);
    sibling = { ...sibling!, daemonEpoch: 'ep_live' } as typeof sibling;
    await post({ decision: 'allow', scope: 'session' });
    expect(vi.mocked(rememberEnvApproval).mock.calls[1]![0]).toMatchObject({ scope: 'session', expiresAt: null, daemonEpoch: 'ep_live' });
  });

  it('given once, deny, or a machine answer that is not allowed (mismatch / expired / denied), NOTHING is mirrored — the machine remembered nothing', async () => {
    await post({ decision: 'allow', scope: 'once' });
    getPendingApprovalStore().remember(pendingEntry(), NOW);
    await post({ decision: 'deny' });
    getPendingApprovalStore().remember(pendingEntry(), NOW);
    sendGrant.mockResolvedValueOnce({ type: 'grant_denied', grantId: 'g', reason: 'approval_mismatch', sig: 'c2ln' });
    await post({ decision: 'allow', scope: '30d' });
    expect(rememberEnvApproval).not.toHaveBeenCalled();
  });

  it('LEN-29: a click the machine allowed OUTRIGHT (it stored nothing — signed remembered:false) writes NO mirror row', async () => {
    sendGrant.mockResolvedValueOnce({ type: 'exec_result', grantId: 'g_click', exitCode: 0, stdoutB64: '', stderrB64: '', truncated: false, remembered: false, sig: 'c2ln' });
    const r = await post({ decision: 'allow', scope: 'until_revoked' });
    expect(r.status).toBe(200);
    expect(rememberEnvApproval).not.toHaveBeenCalled();
  });

  it('LEN-29: a result that does not say the machine stored the approval writes NO mirror row', async () => {
    sendGrant.mockResolvedValueOnce({ type: 'fs_write_result', grantId: 'g_click', ok: true, sig: 'c2ln' });
    expect((await post({ decision: 'allow', scope: '30d' })).status).toBe(200);
    expect(rememberEnvApproval).not.toHaveBeenCalled();
  });

  it('LEN-29: a click the machine asked about and STORED (remembered:true) writes the mirror row', async () => {
    expect((await post({ decision: 'allow', scope: '30d' })).status).toBe(200);
    expect(rememberEnvApproval).toHaveBeenCalledTimes(1);
  });

  it('a mirror write that fails does not change the click\'s answer (the machine already ran it)', async () => {
    vi.mocked(rememberEnvApproval).mockRejectedValueOnce(new Error('db down'));
    const r = await post({ decision: 'allow', scope: '30d' });
    expect(r.status).toBe(200);
  });
});

describe('Codex P1 #5 (review round 1) — DELETE /api/env-bridge/approvals/[approvalId] is OWNER-scoped, never drive-scoped: an owner who left the drive can still revoke; a drive admin who is not the owner cannot', () => {
  const del = (id = 'ch_1') => DELETE(new Request(`http://localhost/api/env-bridge/approvals/${id}`, { method: 'DELETE' }), ctx(id));
  beforeEach(() => {
    vi.mocked(getApprovalMirrorStore).mockResolvedValue({ findById: vi.fn(async (id: string) => (id === 'ch_1' ? { id: 'ch_1', envId: ENV, userId: OWNER } : null)) } as never);
    vi.mocked(revokeLocalEnvApproval).mockResolvedValue({ ok: true, machine: { kind: 'acknowledged', removed: 2 } } as never);
  });

  it('given the machine OWNER (no drive membership consulted at all), should revoke through the same signed path, stamp the mirror, audit, and answer the machine\'s ack', async () => {
    const r = await del();
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ revoked: true, machine: 'acknowledged', approvalId: 'ch_1', removed: 2 });
    expect(revokeLocalEnvApproval).toHaveBeenCalledWith({ envId: ENV, approvalId: 'ch_1', reason: `revoked_by_${OWNER}` });
    expect(markEnvApprovalRevoked).toHaveBeenCalledWith({ id: 'ch_1', envId: ENV, by: OWNER });
    expect(markEnvApprovalAcknowledged).toHaveBeenCalledWith({ id: 'ch_1', envId: ENV, removed: 2 });
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'data.write', userId: OWNER, resourceId: ENV, details: expect.objectContaining({ route: 'env-bridge/approvals', operation: 'revoke', approvalId: 'ch_1' }) }));
  });

  it('given a drive ADMIN who did not enrol the machine, should refuse 403 not_owner naming the owner, audit, and revoke nothing — drive administration buys nothing here', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: ADMIN } as never);
    const r = await del();
    expect(r.status).toBe(403);
    expect(await json(r)).toMatchObject({ reason: 'not_owner', ownerId: OWNER });
    expect(revokeLocalEnvApproval).not.toHaveBeenCalled();
    expect(markEnvApprovalRevoked).not.toHaveBeenCalled();
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'authz.access.denied', userId: ADMIN }));
  });

  it('unacknowledged ⇒ 202 (decision stamped, ack not); no live socket ⇒ 409 (decision stamped); unknown approval ⇒ 404; flag off ⇒ 404', async () => {
    vi.mocked(revokeLocalEnvApproval).mockResolvedValueOnce({ ok: true, machine: { kind: 'unacknowledged', reason: 'timeout' } } as never);
    expect((await del()).status).toBe(202);
    vi.mocked(revokeLocalEnvApproval).mockResolvedValueOnce({ ok: true, machine: { kind: 'no_live_socket' } } as never);
    expect((await del()).status).toBe(409);
    expect(markEnvApprovalRevoked).toHaveBeenCalledTimes(2);
    expect(markEnvApprovalAcknowledged).not.toHaveBeenCalled();
    expect((await del('ch_nope')).status).toBe(404);
    vi.mocked(isLocalEnvsEnabled).mockReturnValue(false);
    expect((await del()).status).toBe(404);
  });
});

/**
 * LEN-1 / ADR 0010 — a click is a decision and a scope. The assertion that
 * used to ride inside the intent is gone from the contract, and nothing on the
 * wire names owner approval data. The body stays strict with ONE tolerated,
 * never-read exception: `assertion`, which a client that predates one-click
 * approvals still sends. The rollout cases at the end of this block are what
 * software already installed does against this server.
 */
describe('POST allow — the click is the decision and the scope, nothing else', () => {
  it('should send exactly { challengeId, scope, expiresAt } inside approvalIntent — no proof field exists to carry', async () => {
    await post({ decision: 'allow', scope: 'chat' });
    expect(sendGrant).toHaveBeenCalledWith({ envId: ENV, frame: FRAME, principal: PRINCIPAL, approvalIntent: { challengeId: 'ch_1', scope: 'chat', expiresAt: NOW + 30_000 } });
  });

  it('given any unknown field but the tolerated one, should 400 and send nothing — nothing on the wire names the owner approval data', async () => {
    const r = await post({ decision: 'allow', scope: 'once', isAdmin: true });
    expect(r.status).toBe(400);
    expect(sendGrant).not.toHaveBeenCalled();
  });

  it('LEN-1 rollout: a client that predates one-click approvals still asks for the passkey and sends its assertion — accepted, and none of it reaches the grant', async () => {
    const r = await post({ decision: 'allow', scope: 'once', assertion: { credentialId: 'pinned-passkey', authenticatorData: 'YXV0aA', clientDataJSON: 'Y2xpZW50', signature: 'c2ln' } });
    expect(r.status).toBe(200);
    expect(sendGrant).toHaveBeenCalledTimes(1);
    expect(sendGrant).toHaveBeenCalledWith({ envId: ENV, frame: FRAME, principal: PRINCIPAL, approvalIntent: { challengeId: 'ch_1', scope: 'once', expiresAt: NOW + 30_000 } });
    const wire = JSON.stringify(sendGrant.mock.calls.at(-1));
    expect(wire).not.toContain('pinned-passkey');
    expect(wire).not.toContain('assertion');
  });

  it('LEN-1 rollout: a malformed assertion from such a client is ignored the same way — it is never parsed, so it can neither pass nor fail', async () => {
    expect((await post({ decision: 'allow', scope: 'once', assertion: 'nope' })).status).toBe(200);
    expect(sendGrant).toHaveBeenCalledTimes(1);
  });

  it('a transport failure does not burn the question — the machine never answered, so the owner never decided', async () => {
    sendGrant.mockRejectedValueOnce(new EnvBridgeError('not_connected', 'nope', {}));
    expect((await post({ decision: 'allow', scope: '30d' })).status).toBe(502);
    expect(getPendingApprovalStore().get('ch_1', NOW)).toBeTruthy();
  });

  it('LEN-1 rollout: a daemon that predates one-click approvals answers approval_unproven — it does NOT burn the question, and the message says what to do', async () => {
    sendGrant.mockResolvedValueOnce({ type: 'grant_denied', grantId: 'g', reason: 'approval_unproven', sig: 'c2ln' });
    const r = await post({ decision: 'allow', scope: '30d' });
    expect(r.status).toBe(409);
    // Still pending: the owner decided nothing the machine could use (the #2599 failure was burning it here).
    expect(getPendingApprovalStore().get('ch_1', NOW)).toBeTruthy();
    const body = await json(r);
    expect(body).toMatchObject({ challengeId: 'ch_1', outcome: 'failed', scope: '30d' });
    expect(body.error).toBe(APPROVAL_UNPROVEN_MESSAGE);
    // The machine's own reason leads, then the cause and the two ways forward — the second only
    // where it exists (a computer paired through Desktop has no such terminal).
    expect(body.error).toMatch(/^approval_unproven: /);
    expect(body.error).toMatch(/predates one-click approvals/);
    expect(body.error).toMatch(/Update PageSpace on that computer/);
    expect(body.error).toMatch(/in the terminal running "pagespace env connect", if it has one/);
    // Nothing ran, so nothing is remembered as an approval.
    expect(rememberEnvApproval).not.toHaveBeenCalled();
    // …so a click the machine CAN use still answers that same question.
    expect((await post({ decision: 'allow', scope: '30d' })).status).toBe(200);
    expect(getPendingApprovalStore().get('ch_1', NOW)).toBeFalsy();
  });

  it('but a DECISION does burn it: an allow that ran, and a deny, both spend the question', async () => {
    expect((await post({ decision: 'allow', scope: '30d' })).status).toBe(200);
    expect(getPendingApprovalStore().get('ch_1', NOW)).toBeFalsy();
    resetPendingApprovalStoreForTesting();
    getPendingApprovalStore().remember(pendingEntry(), NOW);
    expect((await post({ decision: 'deny' })).status).toBe(200);
    expect(getPendingApprovalStore().get('ch_1', NOW)).toBeFalsy();
  });

  it('LEN-17: an approval_mismatch does NOT burn it — the machine spends its challenge only on a verified allow, so the question is restored exactly as it was and a second click reaches the machine', async () => {
    const before = getPendingApprovalStore().get('ch_1', NOW);
    sendGrant.mockResolvedValueOnce({ type: 'grant_denied', grantId: 'g', reason: 'approval_mismatch', sig: 'c2ln' });
    const r = await post({ decision: 'allow', scope: '30d' });
    expect(r.status).toBe(409);
    // The response says the question still stands, so the card keeps it answerable rather than submitting a final answer.
    expect(await json(r)).toMatchObject({ outcome: 'mismatch', restored: true });
    // Readable and answerable from the card, unchanged.
    expect(getPendingApprovalStore().get('ch_1', NOW)).toEqual(before);
    expect((await get()).status).toBe(200);
    expect(rememberEnvApproval).not.toHaveBeenCalled();
    // The second click reaches the machine.
    expect((await post({ decision: 'allow', scope: '30d' })).status).toBe(200);
    expect(sendGrant).toHaveBeenCalledTimes(2);
    expect(getPendingApprovalStore().get('ch_1', NOW)).toBeFalsy();
  });

  it('LEN-17 re-review: an approval_unknown (the machine holds no such question, or another principal / other args) is a mismatch that is NOT restored — another click could never match', async () => {
    sendGrant.mockResolvedValueOnce({ type: 'grant_denied', grantId: 'g', reason: 'approval_unknown', sig: 'c2ln' });
    const r = await post({ decision: 'allow', scope: '30d' });
    expect(r.status).toBe(409);
    const body = await json(r);
    expect(body).toMatchObject({ outcome: 'mismatch', error: 'approval_unknown' });
    expect(body).not.toHaveProperty('restored');
    expect(getPendingApprovalStore().get('ch_1', NOW)).toBeFalsy();
    expect(rememberEnvApproval).not.toHaveBeenCalled();
  });

  it('LEN-17 re-review: when the bounded store has no room to put the question back, the response does not claim it was restored', async () => {
    const store = getPendingApprovalStore();
    sendGrant.mockImplementationOnce(async () => {
      vi.spyOn(store, 'remember').mockReturnValueOnce(false);
      return { type: 'grant_denied', grantId: 'g', reason: 'approval_mismatch', sig: 'c2ln' };
    });
    const body = await json(await post({ decision: 'allow', scope: '30d' }));
    expect(body).toMatchObject({ outcome: 'mismatch' });
    expect(body).not.toHaveProperty('restored');
  });

  it('LEN-17: an approval_mismatch for a question that expired while the click was in flight is not restored', async () => {
    sendGrant.mockImplementationOnce(async () => {
      vi.setSystemTime(NOW + 31_000);
      return { type: 'grant_denied', grantId: 'g', reason: 'approval_mismatch', sig: 'c2ln' };
    });
    const r = await post({ decision: 'allow', scope: '30d' });
    expect(r.status).toBe(409);
    expect(getPendingApprovalStore().size()).toBe(0);
    // Not restored, so the response does not claim it stands: the card answers the tool call as before.
    const body = await json(r);
    expect(body).toMatchObject({ outcome: 'mismatch' });
    expect(body).not.toHaveProperty('restored');
  });

  it('LEN-17: an approval_unproven for a question that is still live says it was restored; one that expired in flight does not', async () => {
    sendGrant.mockResolvedValueOnce({ type: 'grant_denied', grantId: 'g', reason: 'approval_unproven', sig: 'c2ln' });
    expect(await json(await post({ decision: 'allow', scope: '30d' }))).toMatchObject({ outcome: 'failed', restored: true });
    sendGrant.mockImplementationOnce(async () => {
      vi.setSystemTime(NOW + 31_000);
      return { type: 'grant_denied', grantId: 'g', reason: 'approval_unproven', sig: 'c2ln' };
    });
    expect(await json(await post({ decision: 'allow', scope: '30d' }))).not.toHaveProperty('restored');
  });

  it('a refusal that burns the question never says it was restored', async () => {
    sendGrant.mockResolvedValueOnce({ type: 'grant_denied', grantId: 'g', reason: 'declined', sig: 'c2ln' });
    expect(await json(await post({ decision: 'allow', scope: '30d' }))).not.toHaveProperty('restored');
  });

  it('LEN-17: an approval_expired answer burns it — the machine says the question is dead', async () => {
    sendGrant.mockResolvedValueOnce({ type: 'grant_denied', grantId: 'g', reason: 'approval_expired', sig: 'c2ln' });
    expect((await post({ decision: 'allow', scope: '30d' })).status).toBe(410);
    expect(getPendingApprovalStore().get('ch_1', NOW)).toBeFalsy();
    expect((await post({ decision: 'allow', scope: '30d' })).status).toBe(410);
    expect(sendGrant).toHaveBeenCalledTimes(1);
  });

  it('Deny needs no scope and no proof — refusing to run is never the dangerous direction', async () => {
    const r = await post({ decision: 'deny' });
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ outcome: 'denied' });
    expect(sendGrant).not.toHaveBeenCalled();
  });

  it('LEN-3: a request the machine can never remember is not mirrored, whatever scope the owner picked', async () => {
    resetPendingApprovalStoreForTesting();
    getPendingApprovalStore().remember(pendingEntry({ pending: { challengeId: 'ch_1', expiresAt: NOW + 30_000, request: { ...REQUEST, op: 'pty_open', cmd: undefined }, coverage: 'never' } }), NOW);
    expect((await post({ decision: 'allow', scope: 'until_revoked' })).status).toBe(200);
    expect(rememberEnvApproval).not.toHaveBeenCalled();
  });

  it('LEN-3: the chat scope is mirrored against the daemon process, exactly like a session', async () => {
    sibling = { ...sibling!, daemonEpoch: 'ep_live' } as never;
    await post({ decision: 'allow', scope: 'chat' });
    expect(rememberEnvApproval).toHaveBeenCalledWith(expect.objectContaining({ id: 'ch_1', scope: 'chat', expiresAt: null, daemonEpoch: 'ep_live' }));
  });
});
