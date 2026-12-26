import { describe, test, expect, beforeEach, vi } from 'vitest';

// ============================================================================
// Tests for session-tools-runtime.ts — resolveCallerSessionForWorker
//
// A worker works in its SPAWNER's workspace. PERMISSION gates minting;
// workspace lifecycle state never does (issue #2335 product decision —
// orchestration works from any surface):
//  - a bound session is used AS IS, even if ended (the claim reopens it);
//  - an unbound GLOBAL conversation mints with the user's own authority;
//  - an unbound PAGE conversation mints in its agent's drive, gated by the
//    same primitives the manual "New session" route enforces.
// ============================================================================

const {
  mockFindSessionForConversation,
  mockEnsureDriveSessionForConversation,
  mockCheckAccessForSubject,
  mockCheckSessionAccess,
  mockCreateConversationInSession,
  mockSpawnSession,
  mockEndSession,
  mockListSessions,
  mockListSessionConversationsBulk,
  mockCanUserViewPage,
  mockGetDriveIdsForUser,
  mockResolveDriveMembership,
  mockGetConversation,
  mockGetAiAgent,
  mockFindSessionRecord,
  mockRenameSession,
  mockSpawnAutoSession,
  mockIsOwnHomeDrive,
} = vi.hoisted(() => ({
  mockFindSessionForConversation: vi.fn(),
  mockEnsureDriveSessionForConversation: vi.fn(),
  mockCheckAccessForSubject: vi.fn(),
  mockCheckSessionAccess: vi.fn(),
  mockCreateConversationInSession: vi.fn(),
  mockSpawnSession: vi.fn(),
  mockEndSession: vi.fn(),
  mockListSessions: vi.fn(),
  mockListSessionConversationsBulk: vi.fn(),
  mockCanUserViewPage: vi.fn(),
  mockGetDriveIdsForUser: vi.fn(),
  mockResolveDriveMembership: vi.fn(),
  mockGetConversation: vi.fn(),
  mockGetAiAgent: vi.fn(),
  mockFindSessionRecord: vi.fn(),
  mockRenameSession: vi.fn(),
  mockSpawnAutoSession: vi.fn(),
  mockIsOwnHomeDrive: vi.fn(),
}));

vi.mock('@/lib/agent-workspaces/agent-workspaces-runtime', () => ({
  findSessionForConversation: mockFindSessionForConversation,
  ensureDriveSessionForConversation: mockEnsureDriveSessionForConversation,
  checkAccessForSubject: mockCheckAccessForSubject,
  checkSessionAccess: mockCheckSessionAccess,
  createConversationInSession: mockCreateConversationInSession,
  spawnSession: mockSpawnSession,
  spawnAutoSession: mockSpawnAutoSession,
  isOwnHomeDrive: mockIsOwnHomeDrive,
  agentDefaultEnvId: (agent: { defaultEnvId: string | null; sandboxEnabled: boolean }) =>
    agent.sandboxEnabled && agent.defaultEnvId ? agent.defaultEnvId : null,
  endSession: mockEndSession,
  listSessions: mockListSessions,
  listSessionConversationsBulk: mockListSessionConversationsBulk,
  provisionSessionSandbox: vi.fn(),
  getAgentSessionStore: vi.fn(),
  findSessionRecord: mockFindSessionRecord,
  renameSession: mockRenameSession,
}));
vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
  canUserViewPage: mockCanUserViewPage,
  getDriveIdsForUser: mockGetDriveIdsForUser,
}));
// The tenant gather is mocked (it reads the DB); the pure access decision and
// the pure redaction rule are deliberately REAL — the whole point of the
// shared-workspace listing is that it reuses those exact functions.
vi.mock('@pagespace/lib/services/agent-workspaces/agent-workspace-tenant', () => ({
  resolveDriveMembership: mockResolveDriveMembership,
}));
vi.mock('@/lib/repositories/conversation-repository', () => ({
  conversationRepository: { getConversation: mockGetConversation, getAiAgent: mockGetAiAgent },
}));
const mockFindOwnImagoHomeDriveId = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock('@/lib/ai/core/imago-agent-context', () => ({ findOwnImagoHomeDriveId: mockFindOwnImagoHomeDriveId }));
vi.mock('@pagespace/db/db', () => ({ db: {} }));
vi.mock('@/lib/agent-workspaces/workspace-shells-runtime', () => ({
  getSessionShellStore: vi.fn(),
  killShellById: vi.fn(),
  listShells: vi.fn(),
  spawnShell: vi.fn(),
}));
const { mockAbortConversationStreams } = vi.hoisted(() => ({
  mockAbortConversationStreams: vi.fn(),
}));
vi.mock('@/lib/ai/core/abort-conversation-streams', () => ({
  abortConversationStreams: mockAbortConversationStreams,
}));
vi.mock('../shell-io', () => ({
  createShellIo: vi.fn(),
  realtimeShellIoTransport: {},
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ audit: vi.fn() }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { ai: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
}));

import { resolveCallerSessionForWorker, buildSessionToolsDeps } from '../session-tools-runtime';
import { NewChatPlaceUnavailableError } from '@/lib/conversations/new-assistant-chat';
import { audit } from '@pagespace/lib/audit/audit-log';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const sessionRow = { id: 'ses-1', ownerId: 'user-1', endedAt: null };
/** The caller's credential (D-OW-45): every access gate is asked of it. */
const USER_1 = credentialActor('user-1', null);
const pageConversation = { id: 'conv-p', type: 'page', userId: 'user-1', isActive: true, contextId: 'agent-1' };

beforeEach(() => {
  vi.clearAllMocks();
  // Default to "still allowed". Every placement path runs the session-access
  // decision, so without a default `clearAllMocks` would leave it resolving
  // `undefined` and every unrelated test would fail on the access read rather
  // than on what it is actually asserting. Tests about revocation override it.
  mockCheckSessionAccess.mockResolvedValue({ allowed: true });
  mockListSessions.mockResolvedValue([]);
  mockFindSessionRecord.mockResolvedValue({ id: 'ses-1', ownerId: 'user-1', driveId: 'drive-1' });
  mockRenameSession.mockResolvedValue({ workspaceId: 'ses-1', name: 'Renamed' });
  // Agents live in team drives unless a test says otherwise.
  mockIsOwnHomeDrive.mockResolvedValue(false);
});

describe('resolveCallerSessionForWorker', () => {
  test('a conversation already bound to a session resolves it directly — no auto-bind attempted', async () => {
    mockFindSessionForConversation.mockResolvedValue(sessionRow);

    const resolved = await resolveCallerSessionForWorker('conv-1', USER_1);

    expect(resolved).toEqual({ ok: true, session: sessionRow });
    expect(mockGetConversation).toHaveBeenCalledWith('conv-1');
    expect(mockEnsureDriveSessionForConversation).not.toHaveBeenCalled();
  });

  test('a conversation bound to an ENDED session still resolves it — lifecycle state never gates orchestration; the worker claim reopens the listing (issue #2335)', async () => {
    const ended = { ...sessionRow, endedAt: new Date() };
    mockFindSessionForConversation.mockResolvedValue(ended);

    const resolved = await resolveCallerSessionForWorker('conv-1', USER_1);

    expect(resolved).toEqual({ ok: true, session: ended });
    expect(mockEnsureDriveSessionForConversation).not.toHaveBeenCalled();
  });

  // The binding is permanent; drive membership is not. A member who spawned a
  // worker into a shared workspace and then lost the drive still resolves to
  // that workspace here, so the early return has to re-run the permission
  // decision — otherwise this path hands a revoked member a worker, and with
  // it code execution, inside another tenant's live sandbox and filesystem.
  test('a bound session belonging to a drive the caller LOST refuses — revocation gates placement even though lifecycle state does not', async () => {
    mockFindSessionForConversation.mockResolvedValue(sessionRow);
    mockCheckSessionAccess.mockResolvedValue({ allowed: false, reason: 'drive_access_denied' });

    const resolved = await resolveCallerSessionForWorker('conv-1', USER_1);

    expect(resolved).toEqual({ ok: false, reason: 'not_permitted' });
    expect(mockCheckSessionAccess).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }), 'ses-1');
    // Refused on permission, not by falling through to the minting path — a
    // fallthrough would quietly start a SECOND workspace for a revoked caller.
    expect(mockGetConversation).not.toHaveBeenCalled();
    expect(mockEnsureDriveSessionForConversation).not.toHaveBeenCalled();
  });

  test('an ENDED session the caller still has access to resolves — the check reads permission only, never lifecycle', async () => {
    const ended = { ...sessionRow, endedAt: new Date() };
    mockFindSessionForConversation.mockResolvedValue(ended);
    mockCheckSessionAccess.mockResolvedValue({ allowed: true });

    await expect(resolveCallerSessionForWorker('conv-1', USER_1)).resolves.toEqual({
      ok: true,
      session: ended,
    });
  });

  test('an unbound PAGE conversation mints a session in ITS AGENT\'S drive when the caller passes the agent view check and the drive access check', async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue(pageConversation);
    mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'drive-1', title: 'Agent', type: 'AI_CHAT' });
    mockCanUserViewPage.mockResolvedValue(true);
    mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
    mockEnsureDriveSessionForConversation.mockResolvedValue({ ok: true, session: sessionRow });

    const resolved = await resolveCallerSessionForWorker('conv-p', USER_1);

    expect(resolved).toEqual({ ok: true, session: sessionRow });
    expect(mockCheckAccessForSubject).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }), {
      ownerId: 'user-1',
      driveId: 'drive-1',
    });
    // The agent's TITLE rides along so the lazily minted workspace is labelled
    // with the agent rather than the generic fallback. This is the DEFAULT
    // placement — the most travelled minting path, and the one that went on
    // producing nameless "Session" rows after the other two were fixed.
    // No default env and a TEAM drive: ephemeral, decided by a plain read of
    // the owner's Home drive — the Home path (and any Home-drive provisioning
    // it could trigger) is never taken.
    expect(mockIsOwnHomeDrive).toHaveBeenCalledWith('user-1', 'drive-1');
    expect(mockEnsureDriveSessionForConversation).toHaveBeenCalledWith('conv-p', expect.objectContaining({ userId: 'user-1' }), 'drive-1', 'Agent', null);
  });

  test("an unbound PAGE conversation whose agent has Sandbox on and a defaultEnvId mints its session IN that env", async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue(pageConversation);
    mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'drive-1', title: 'Agent', type: 'AI_CHAT', defaultEnvId: 'env-dev', sandboxEnabled: true });
    mockCanUserViewPage.mockResolvedValue(true);
    mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
    mockEnsureDriveSessionForConversation.mockResolvedValue({ ok: true, session: sessionRow });

    await resolveCallerSessionForWorker('conv-p', USER_1);

    expect(mockEnsureDriveSessionForConversation).toHaveBeenCalledWith('conv-p', expect.anything(), 'drive-1', 'Agent', 'env-dev');
  });

  test("an unbound PAGE conversation of a private agent mints its session under a neutral label", async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue(pageConversation);
    mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'drive-1', title: 'Release Bot', type: 'AI_CHAT', defaultEnvId: null, sandboxEnabled: true, isPrivate: true });
    mockIsOwnHomeDrive.mockResolvedValue(false);
    mockCanUserViewPage.mockResolvedValue(true);
    mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
    mockEnsureDriveSessionForConversation.mockResolvedValue({ ok: true, session: sessionRow });

    await resolveCallerSessionForWorker('conv-p', USER_1);

    expect(mockEnsureDriveSessionForConversation).toHaveBeenCalledWith('conv-p', expect.anything(), 'drive-1', 'Agent', null);
  });

  test("an unbound PAGE conversation whose agent's defaultEnvId is set but Sandbox is OFF ignores it — the stored default is inert", async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue(pageConversation);
    mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'drive-1', title: 'Agent', type: 'AI_CHAT', defaultEnvId: 'env-dev', sandboxEnabled: false });
    mockCanUserViewPage.mockResolvedValue(true);
    mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
    mockEnsureDriveSessionForConversation.mockResolvedValue({ ok: true, session: sessionRow });

    await resolveCallerSessionForWorker('conv-p', USER_1);

    expect(mockEnsureDriveSessionForConversation).toHaveBeenCalledWith('conv-p', expect.anything(), 'drive-1', 'Agent', null);
  });

  test("the owner's own Imago conversation mints its session in Home", async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue(pageConversation);
    mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'home-drive', title: 'Imago', type: 'AI_CHAT', defaultEnvId: null, sandboxEnabled: true });
    mockFindOwnImagoHomeDriveId.mockResolvedValueOnce('home-drive');
    mockIsOwnHomeDrive.mockResolvedValue(true);
    mockCanUserViewPage.mockResolvedValue(true);
    mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
    mockEnsureDriveSessionForConversation.mockResolvedValue({ ok: true, session: sessionRow });

    await resolveCallerSessionForWorker('conv-p', USER_1);

    expect(mockEnsureDriveSessionForConversation).toHaveBeenCalledWith('conv-p', expect.anything(), 'home-drive', 'Imago', 'home', { requireHome: true });
  });

  test('a PAGE conversation whose agent the caller cannot view refuses with not_permitted — RBAC is the gate, not binding state', async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue(pageConversation);
    mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'drive-1', title: 'Agent', type: 'AI_CHAT' });
    mockCanUserViewPage.mockResolvedValue(false);

    const resolved = await resolveCallerSessionForWorker('conv-p', USER_1);

    expect(resolved).toEqual({ ok: false, reason: 'not_permitted' });
    expect(mockEnsureDriveSessionForConversation).not.toHaveBeenCalled();
  });

  test('a PAGE conversation whose drive refuses the spawn (checkAccessForSubject) refuses with not_permitted', async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue(pageConversation);
    mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'drive-1', title: 'Agent', type: 'AI_CHAT' });
    mockCanUserViewPage.mockResolvedValue(true);
    mockCheckAccessForSubject.mockResolvedValue({ allowed: false, reason: 'not_a_member' });

    const resolved = await resolveCallerSessionForWorker('conv-p', USER_1);

    expect(resolved).toEqual({ ok: false, reason: 'not_permitted' });
    expect(mockEnsureDriveSessionForConversation).not.toHaveBeenCalled();
  });

  test('a foreign or history-deleted conversation refuses with no_session — the H1 ownership gate holds before any mint', async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue({ ...pageConversation, userId: 'someone-else' });

    const resolved = await resolveCallerSessionForWorker('conv-p', USER_1);

    expect(resolved).toEqual({ ok: false, reason: 'no_session' });
    expect(mockEnsureDriveSessionForConversation).not.toHaveBeenCalled();
  });

  test('a client (API-managed) conversation keeps the truthful no_session refusal', async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue({ id: 'conv-c', type: 'client', userId: 'user-1', isActive: true, contextId: null });

    const resolved = await resolveCallerSessionForWorker('conv-c', USER_1);

    expect(resolved).toEqual({ ok: false, reason: 'no_session' });
    expect(mockEnsureDriveSessionForConversation).not.toHaveBeenCalled();
  });

  test('a session-cap refusal surfaces as session_limit_reached, not a generic no_session', async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue(pageConversation);
    mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'drive-1', title: 'Agent', type: 'AI_CHAT' });
    mockCanUserViewPage.mockResolvedValue(true);
    mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
    mockEnsureDriveSessionForConversation.mockResolvedValue({ ok: false, reason: 'session_limit_reached' });

    const resolved = await resolveCallerSessionForWorker('conv-p', USER_1);

    expect(resolved).toEqual({ ok: false, reason: 'session_limit_reached' });
  });

  test('a transient spawn failure degrades to no_session — the caller retries a fresh spawn later', async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockGetConversation.mockResolvedValue(pageConversation);
    mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'drive-1', title: 'Agent', type: 'AI_CHAT' });
    mockCanUserViewPage.mockResolvedValue(true);
    mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
    mockEnsureDriveSessionForConversation.mockResolvedValue({ ok: false, reason: 'spawn_failed' });

    const resolved = await resolveCallerSessionForWorker('conv-p', USER_1);

    expect(resolved).toEqual({ ok: false, reason: 'no_session' });
  });
});

// ============================================================================
// Tests for session-tools-runtime.ts — createWorkerSession's placement logic
//
// The dep spawn_session calls. Placement is permission-gated, never
// binding-state-gated: omitted = the caller's own workspace, 'new' = a
// freshly minted ISOLATED workspace, anything else = an existing workspaceId
// the caller may use.
// ============================================================================

describe('createWorkerSession — placement', () => {
  const baseInput = {
    conversationId: 'worker-conv-new',
    callerConversationId: 'conv-caller',
    actor: USER_1,
    agentPageId: null as string | null,
    name: 'worker',
    allowedDriveIds: [] as string[],
  };

  test('workspace omitted: resolves the caller\'s own session and creates the worker there', async () => {
    mockFindSessionForConversation.mockResolvedValue({ id: 'ses-caller', ownerId: 'user-1', endedAt: null });
    mockCreateConversationInSession.mockResolvedValue({ agentPageId: null });

    const deps = buildSessionToolsDeps();
    const result = await deps.createWorkerSession(baseInput);

    expect(result).toEqual({ ok: true, workspaceId: 'ses-caller' });
    expect(mockCreateConversationInSession).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'ses-caller', conversationId: 'worker-conv-new' }),
    );
    expect(mockSpawnSession).not.toHaveBeenCalled();
    // Placement into the caller's OWN bound workspace is gated by the same
    // session-access decision as an explicit workspaceId target. This used to
    // assert the opposite (`not.toHaveBeenCalled`), pinning the gap where a
    // permanent binding outlived the drive membership that justified it.
    expect(mockCheckSessionAccess).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }), 'ses-caller');
  });

  test('workspace omitted, but the caller LOST the drive: refused, and no worker is created', async () => {
    mockFindSessionForConversation.mockResolvedValue({ id: 'ses-caller', ownerId: 'user-1', endedAt: null });
    mockCheckSessionAccess.mockResolvedValue({ allowed: false, reason: 'drive_access_denied' });

    const deps = buildSessionToolsDeps();
    const result = await deps.createWorkerSession(baseInput);

    expect(result).toEqual(expect.objectContaining({ ok: false, reason: 'not_permitted' }));
    expect(mockCreateConversationInSession).not.toHaveBeenCalled();
    expect(mockSpawnSession).not.toHaveBeenCalled();
  });

  describe('workspace: "new"', () => {
    test('with freshSandbox (sandbox: "new"), mints it EPHEMERAL — an isolated machine, even for the assistant whose default is Home', async () => {
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockResolvedValue({ agentPageId: null });

      const deps = buildSessionToolsDeps();
      await deps.createWorkerSession({ ...baseInput, workspace: 'new', freshSandbox: true });

      expect(mockSpawnAutoSession).toHaveBeenCalledWith(expect.objectContaining({ driveId: null, env: null }));
    });

    test('with freshSandbox for a page agent that HAS a default env, still mints it ephemeral — the explicit choice wins', async () => {
      mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'drive-1', title: 'Builder', defaultEnvId: 'env-default', sandboxEnabled: true });
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockResolvedValue({ agentPageId: null });

      const deps = buildSessionToolsDeps();
      await deps.createWorkerSession({ ...baseInput, agentPageId: 'agent-1', workspace: 'new', freshSandbox: true });

      expect(mockSpawnAutoSession).toHaveBeenCalledWith(expect.objectContaining({ driveId: 'drive-1', env: null }));
    });

    test('mints an isolated workspace and creates the worker in it', async () => {
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockResolvedValue({ agentPageId: null });

      const deps = buildSessionToolsDeps();
      const result = await deps.createWorkerSession({ ...baseInput, workspace: 'new' });

      expect(result).toEqual({ ok: true, workspaceId: 'ses-fresh' });
      expect(mockSpawnAutoSession).toHaveBeenCalledWith(
        expect.objectContaining({ actor: expect.objectContaining({ userId: 'user-1' }), driveId: null, env: 'home' }),
      );
      expect(mockCreateConversationInSession).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: 'ses-fresh' }),
      );
      expect(mockEndSession).not.toHaveBeenCalled();
    });

    /**
     * THE BUG THIS EPIC OPENED WITH. This path used to call `spawnSession`
     * with no `name` at all, so every workspace an agent minted was born
     * `null` and rendered in its owner's sidebar as the literal fallback
     * "Session" — permanently, because nothing could rename it either.
     */
    test('never mints a NAMELESS workspace: a global spawn is auto-labelled', async () => {
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockResolvedValue({ agentPageId: null });

      const deps = buildSessionToolsDeps();
      await deps.createWorkerSession({ ...baseInput, workspace: 'new' });

      expect(mockSpawnAutoSession).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Imago' }),
      );
    });

    test('auto-labels from the AGENT when spawning for a page agent', async () => {
      mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'drive-1', title: 'Release Bot' });
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockResolvedValue({ agentPageId: null });

      const deps = buildSessionToolsDeps();
      await deps.createWorkerSession({ ...baseInput, agentPageId: 'agent-1', workspace: 'new' });

      expect(mockSpawnAutoSession).toHaveBeenCalledWith(expect.objectContaining({ name: 'Release Bot' }));
    });

    test('labels the workspace of a private agent neutrally, and by its title in the own Home', async () => {
      mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'drive-1', title: 'Release Bot', isPrivate: true });
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockResolvedValue({ agentPageId: 'agent-1' });

      const deps = buildSessionToolsDeps();
      for (const inHome of [false, true]) {
        mockIsOwnHomeDrive.mockResolvedValue(inHome);
        await deps.createWorkerSession({ ...baseInput, agentPageId: 'agent-1', workspace: 'new' });
      }

      expect(mockSpawnAutoSession.mock.calls.map(([input]) => input.name)).toEqual(['Agent', 'Release Bot']);
    });

    test('scans past an existing label rather than colliding with it', async () => {
      // Cosmetic uniqueness only — names carry no constraint — but a sidebar
      // of five identical rows is unreadable.
      mockListSessions.mockResolvedValue([{ name: 'Imago' }, { name: 'Imago 2' }]);
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockResolvedValue({ agentPageId: null });

      const deps = buildSessionToolsDeps();
      await deps.createWorkerSession({ ...baseInput, workspace: 'new' });

      expect(mockSpawnAutoSession).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Imago 3' }),
      );
    });

    test('given the uniqueness read failing, still spawns — with the bare label', async () => {
      // A cosmetic suffix must never be the reason a spawn fails. Degrading
      // costs at most a duplicate name (they carry no uniqueness constraint);
      // refusing would cost the whole workspace.
      mockListSessions.mockRejectedValue(new Error('database unavailable'));
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockResolvedValue({ agentPageId: null });

      const deps = buildSessionToolsDeps();
      const result = await deps.createWorkerSession({ ...baseInput, workspace: 'new' });

      expect(result).toEqual(expect.objectContaining({ ok: true }));
      expect(mockSpawnAutoSession).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Imago' }),
      );
    });

    test("the model's own workspaceName wins, trimmed", async () => {
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockResolvedValue({ agentPageId: null });

      const deps = buildSessionToolsDeps();
      await deps.createWorkerSession({ ...baseInput, workspace: 'new', workspaceName: '  Migration run  ' });

      expect(mockSpawnAutoSession).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Migration run' }),
      );
      // The derivation is skipped entirely when the model supplied a label.
      expect(mockListSessions).not.toHaveBeenCalled();
    });

    test('bounds an over-long workspaceName rather than refusing the spawn', async () => {
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockResolvedValue({ agentPageId: null });

      const deps = buildSessionToolsDeps();
      await deps.createWorkerSession({ ...baseInput, workspace: 'new', workspaceName: 'x'.repeat(500) });

      const name = mockSpawnAutoSession.mock.calls[0][0].name as string;
      expect(name).toHaveLength(120);
    });

    test('derives the drive from the target agent when spawning for a page agent, and denies without checking spawnSession if the drive refuses', async () => {
      mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'drive-1' });
      mockCheckAccessForSubject.mockResolvedValue({ allowed: false, reason: 'drive_access_denied' });

      const deps = buildSessionToolsDeps();
      const result = await deps.createWorkerSession({ ...baseInput, agentPageId: 'agent-1', workspace: 'new' });

      expect(result).toEqual(expect.objectContaining({ ok: false, reason: 'not_permitted' }));
      expect(mockCheckAccessForSubject).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }), expect.objectContaining({ driveId: 'drive-1' }));
      expect(mockSpawnAutoSession).not.toHaveBeenCalled();
    });

    test("honors the target agent's own defaultEnvId when Sandbox is enabled (review — general-purpose self-review, PR #2513: this path fetched defaultEnvId/sandboxEnabled but never applied them)", async () => {
      mockGetConversation.mockResolvedValue({ type: 'page', contextId: 'agent-1', userId: 'user-1', isActive: true });
      mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'drive-1', defaultEnvId: 'env-default', sandboxEnabled: true });
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockResolvedValue({ agentPageId: null });

      const deps = buildSessionToolsDeps();
      await deps.createWorkerSession({ ...baseInput, agentPageId: 'agent-1', workspace: 'new' });

      expect(mockSpawnAutoSession).toHaveBeenCalledWith(
        expect.objectContaining({ actor: expect.objectContaining({ userId: 'user-1' }), driveId: 'drive-1', env: 'env-default' }),
      );
    });

    test('does NOT apply defaultEnvId while the agent\'s Sandbox switch is off — the stored default stays inert', async () => {
      mockGetAiAgent.mockResolvedValue({ id: 'agent-1', driveId: 'drive-1', defaultEnvId: 'env-default', sandboxEnabled: false });
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockResolvedValue({ agentPageId: null });

      const deps = buildSessionToolsDeps();
      await deps.createWorkerSession({ ...baseInput, agentPageId: 'agent-1', workspace: 'new' });

      expect(mockSpawnAutoSession).toHaveBeenCalledWith(
        expect.objectContaining({ actor: expect.objectContaining({ userId: 'user-1' }), driveId: 'drive-1', env: null }),
      );
    });

    test('a spawnSession cap refusal propagates as session_limit_reached', async () => {
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: false, reason: 'session_limit_reached' });

      const deps = buildSessionToolsDeps();
      const result = await deps.createWorkerSession({ ...baseInput, workspace: 'new' });

      expect(result).toEqual(expect.objectContaining({ ok: false, reason: 'session_limit_reached' }));
      expect(mockCreateConversationInSession).not.toHaveBeenCalled();
    });

    test('a create failure on a genuinely UNBOUND fresh worker unwinds the freshly minted workspace', async () => {
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockRejectedValue(new Error('conversation_unavailable'));
      // Re-verification finds the worker genuinely never got bound.
      mockFindSessionForConversation.mockResolvedValue(null);
      mockEndSession.mockResolvedValue(undefined);

      const deps = buildSessionToolsDeps();
      const result = await deps.createWorkerSession({ ...baseInput, workspace: 'new' });

      expect(result).toEqual(expect.objectContaining({ ok: false }));
      expect(mockEndSession).toHaveBeenCalledWith('ses-fresh');
    });

    test('a worker whose page cannot be made is refused with a reason to try again, and its fresh workspace is unwound', async () => {
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockRejectedValue(new NewChatPlaceUnavailableError());
      mockFindSessionForConversation.mockResolvedValue(null);
      mockEndSession.mockResolvedValue(undefined);

      const result = await buildSessionToolsDeps().createWorkerSession({ ...baseInput, workspace: 'new' });

      expect(result).toEqual({ ok: false, reason: 'conversation_unavailable', detail: expect.stringContaining('Try again') });
      expect(mockEndSession).toHaveBeenCalledWith('ses-fresh');
    });

    test('AMBIGUOUS THROW: the claim actually committed despite the thrown error — reports SUCCESS and never unwinds the workspace the worker is genuinely bound to', async () => {
      // The exact hazard this regression-tests: createConversationInSession
      // throws (e.g. a dropped connection after the guarded UPDATE already
      // committed server-side), but the worker IS bound to the freshly
      // minted workspace. Unwinding blind here would orphan a live worker
      // on a session this call itself just killed, unreachable forever.
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockRejectedValue(new Error('connection reset'));
      mockFindSessionForConversation.mockResolvedValue({ id: 'ses-fresh', ownerId: 'user-1', endedAt: null });
      mockGetConversation.mockResolvedValue(pageConversation);

      const deps = buildSessionToolsDeps();
      const result = await deps.createWorkerSession({ ...baseInput, workspace: 'new' });

      expect(result).toEqual({ ok: true, workspaceId: 'ses-fresh', assistantPageId: 'agent-1' });
      expect(mockEndSession).not.toHaveBeenCalled();
    });

    test('a worker that committed despite the throw is answered with the page it is on, as one that did not throw', async () => {
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockRejectedValue(new Error('connection reset'));
      mockFindSessionForConversation.mockResolvedValue({ id: 'ses-fresh', ownerId: 'user-1', endedAt: null });
      mockGetConversation.mockResolvedValue({ ...pageConversation, contextId: 'imago-page' });

      const deps = buildSessionToolsDeps();
      expect(await deps.createWorkerSession({ ...baseInput, workspace: 'new' }))
        .toEqual({ ok: true, workspaceId: 'ses-fresh', assistantPageId: 'imago-page' });
    });

    test('a worker that committed despite the throw is still answered when its page cannot be read', async () => {
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockRejectedValue(new Error('connection reset'));
      mockFindSessionForConversation.mockResolvedValue({ id: 'ses-fresh', ownerId: 'user-1', endedAt: null });
      // The caller's chat can be read, the worker's cannot.
      mockGetConversation.mockResolvedValueOnce(pageConversation).mockRejectedValueOnce(new Error('DB unreachable'));

      const deps = buildSessionToolsDeps();
      expect(await deps.createWorkerSession({ ...baseInput, workspace: 'new' }))
        .toEqual({ ok: true, workspaceId: 'ses-fresh' });
      expect(mockEndSession).not.toHaveBeenCalled();
    });

    test('re-verification itself fails: the workspace is left alone rather than gambled on, and the original failure is still reported', async () => {
      mockCheckAccessForSubject.mockResolvedValue({ allowed: true });
      mockSpawnAutoSession.mockResolvedValue({ ok: true, session: { id: 'ses-fresh' } });
      mockCreateConversationInSession.mockRejectedValue(new Error('connection reset'));
      mockFindSessionForConversation.mockRejectedValue(new Error('DB unreachable'));

      const deps = buildSessionToolsDeps();
      const result = await deps.createWorkerSession({ ...baseInput, workspace: 'new' });

      expect(result).toEqual(expect.objectContaining({ ok: false }));
      expect(mockEndSession).not.toHaveBeenCalled();
    });
  });

  describe('workspace: an explicit workspaceId', () => {
    test('creates the worker directly in the named workspace when the caller may use it', async () => {
      mockCheckSessionAccess.mockResolvedValue({ allowed: true });
      mockCreateConversationInSession.mockResolvedValue({ agentPageId: null });

      const deps = buildSessionToolsDeps();
      const result = await deps.createWorkerSession({ ...baseInput, workspace: 'ses-target' });

      expect(result).toEqual({ ok: true, workspaceId: 'ses-target' });
      expect(mockCheckSessionAccess).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }), 'ses-target');
      expect(mockCreateConversationInSession).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: 'ses-target' }),
      );
      expect(mockSpawnSession).not.toHaveBeenCalled();
    });

    test('a workspace the caller may not use reads as nonexistent — never distinguished from a missing id', async () => {
      mockCheckSessionAccess.mockResolvedValue({ allowed: false, reason: 'drive_access_denied' });

      const deps = buildSessionToolsDeps();
      const result = await deps.createWorkerSession({ ...baseInput, workspace: 'someone-elses-ses' });

      expect(result).toEqual(expect.objectContaining({ ok: false, reason: 'workspace_not_found' }));
      expect(mockCreateConversationInSession).not.toHaveBeenCalled();
    });
  });
});

// ============================================================================
// Tests for session-tools-runtime.ts — killWorker (kill_session's wired dep)
//
// CONTRACT PIN for kill_session's description claim "Workers share YOUR
// session's sandbox, so stopping one never tears the sandbox down" (spec §5;
// the pure-layer half lives in session-tools-contract.test.ts): the wired
// dep only aborts the worker's in-flight runs — it must never call the
// workspace-lifecycle endSession, and it reports spriteTornDown: false.
// ============================================================================

describe('killWorker — kill_session never tears the sandbox down', () => {
  test('aborts the worker conversation\'s own streams and nothing else — the workspace lifecycle is untouched', async () => {
    mockAbortConversationStreams.mockResolvedValue(undefined);

    const deps = buildSessionToolsDeps();
    const result = await deps.killWorker({
      conversationId: 'conv-worker',
      streamOwnerId: 'user-1',
      actingUserId: 'user-1',
    });

    expect(result).toEqual({ ok: true, spriteTornDown: false });
    expect(mockAbortConversationStreams).toHaveBeenCalledWith({ conversationId: 'conv-worker', userId: 'user-1' });
    expect(mockEndSession).not.toHaveBeenCalled();
  });

  test('aborts as the WORKER\'S OWNER, not the caller — otherwise a drive admin\'s kill silently no-ops', async () => {
    // `abortConversationStreams` filters `ai_stream_sessions` by user id, so
    // passing the acting admin here would match zero rows: the worker would keep
    // running and `kill_session` would report success. Authorization for the
    // cross-member kill is settled before this call (`checkWorkspaceEndAccess`);
    // this is only about addressing the right rows.
    mockAbortConversationStreams.mockResolvedValue(undefined);

    const deps = buildSessionToolsDeps();
    await deps.killWorker({
      conversationId: 'conv-worker',
      streamOwnerId: 'worker-owner',
      actingUserId: 'drive-admin',
    });

    expect(mockAbortConversationStreams).toHaveBeenCalledWith({
      conversationId: 'conv-worker',
      userId: 'worker-owner',
    });
  });

  test('a cross-member kill leaves an audit record naming BOTH parties — the abort row alone cannot say who did it', async () => {
    // The abort is recorded under the WORKER'S OWNER (the test above), and the
    // owner sees only a stream that stopped. This is the one place both
    // identities are in hand, so it is the only place the record can be made.
    mockAbortConversationStreams.mockResolvedValue(undefined);

    const deps = buildSessionToolsDeps();
    await deps.killWorker({
      conversationId: 'conv-worker',
      streamOwnerId: 'worker-owner',
      actingUserId: 'drive-admin',
    });

    // Through the AUDIT pipeline, not the ordinary logger: this is the record
    // a dispute or incident review queries, so it has to reach the
    // tamper-evident log rather than only the console.
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'admin.session.terminate.success',
        userId: 'drive-admin',
        resourceType: 'agent_worker',
        resourceId: 'conv-worker',
        details: expect.objectContaining({ workerOwnerId: 'worker-owner' }),
      }),
    );
  });

  test('an owner stopping their OWN worker records nothing — every kill would otherwise warn, and a log that always fires says nothing', async () => {
    mockAbortConversationStreams.mockResolvedValue(undefined);

    const deps = buildSessionToolsDeps();
    await deps.killWorker({
      conversationId: 'conv-worker',
      streamOwnerId: 'user-1',
      actingUserId: 'user-1',
    });

    expect(audit).not.toHaveBeenCalled();
  });

  test('a cross-member kill whose abort REJECTS records the failure, not a termination — the tamper-evident log may not claim a stop that did not land', async () => {
    // `killWorker` returns ok: true either way (the transcript survives
    // regardless), so nothing downstream can tell these apart. If the record
    // were written before the abort, the one log built to be trustworthy would
    // be the one asserting a worker stopped while it kept running.
    mockAbortConversationStreams.mockRejectedValue(new Error('realtime unreachable'));

    const deps = buildSessionToolsDeps();
    await deps.killWorker({
      conversationId: 'conv-worker',
      streamOwnerId: 'worker-owner',
      actingUserId: 'drive-admin',
    });

    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'admin.session.terminate.failure',
        userId: 'drive-admin',
        resourceId: 'conv-worker',
        details: expect.objectContaining({ workerOwnerId: 'worker-owner' }),
      }),
    );
  });

  test('a failed stream abort still reports success — the conversation and transcript survive regardless, and there is no sandbox to have failed on', async () => {
    mockAbortConversationStreams.mockRejectedValue(new Error('realtime unreachable'));

    const deps = buildSessionToolsDeps();
    const result = await deps.killWorker({
      conversationId: 'conv-worker',
      streamOwnerId: 'user-1',
      actingUserId: 'user-1',
    });

    expect(result).toEqual({ ok: true, spriteTornDown: false });
    expect(mockEndSession).not.toHaveBeenCalled();
  });
});

// ============================================================================
// Tests for session-tools-runtime.ts — listSharedWorkspaces (discovery
// symmetry, PR #2336's flagged asymmetry)
//
// The spawn gate's explicit-workspaceId path admits any caller
// `checkSessionAccess` allows (owner OR drive member); discovery must
// enumerate by the SAME decision. These tests run the REAL pure gate
// (`decideAgentSessionAccess`) and the REAL redaction rule
// (`redactConversationTitleForViewer`) — only the IO gathers are mocked.
// ============================================================================

describe('listSharedWorkspaces — member-visible discovery, gated by the one session-access decision', () => {
  const VIEWER = 'user-1';
  const OTHER_OWNER = 'user-2';

  const sharedSession = {
    // Both ids, as the real DTO carries them.
    workspaceId: 'ses-shared',
    sessionId: 'ses-shared',
    driveId: 'drive-member',
    ownerId: OTHER_OWNER,
    name: 'team workspace',
    sandboxStatus: 'running' as const,
    createdAt: '2026-08-01T00:00:00.000Z',
    lastActiveAt: '2026-08-02T00:00:00.000Z',
    endedAt: null,
  };

  test('a drive the caller belongs to lists other members\' sessions; the caller\'s own rows and the current workspace are excluded; a page-permission-only drive (membership none) is never even queried', async () => {
    mockGetDriveIdsForUser.mockResolvedValue(['drive-member', 'drive-page-only']);
    mockResolveDriveMembership.mockImplementation(async ({ driveId }: { driveId: string }) =>
      driveId === 'drive-member' ? 'member' : 'none',
    );
    mockListSessions.mockResolvedValue([
      sharedSession,
      // The caller's OWN session in the shared drive — the own listing's job.
      { ...sharedSession, workspaceId: 'ses-mine', sessionId: 'ses-mine', ownerId: VIEWER },
      // The caller's CURRENT workspace — the top-level detail view.
      { ...sharedSession, workspaceId: 'ses-current', sessionId: 'ses-current' },
    ]);
    mockListSessionConversationsBulk.mockResolvedValue(new Map());

    const deps = buildSessionToolsDeps();
    const shared = await deps.listSharedWorkspaces({ actor: credentialActor(VIEWER, null), excludeWorkspaceId: 'ses-current' });

    expect(shared.map((w) => w.workspaceId)).toEqual(['ses-shared']);
    expect(shared[0]).toEqual(
      expect.objectContaining({ driveId: 'drive-member', name: 'team workspace', sandbox: 'running' }),
    );
    expect(mockListSessions).toHaveBeenCalledTimes(1);
    expect(mockListSessions).toHaveBeenCalledWith({ driveId: 'drive-member' });
    expect(mockListSessionConversationsBulk).toHaveBeenCalledWith(['ses-shared'], expect.objectContaining({ userId: VIEWER }));
  });

  test('a NON-member sees nothing: the same pure decision that refuses the spawn refuses the discovery', async () => {
    mockGetDriveIdsForUser.mockResolvedValue(['drive-page-only']);
    mockResolveDriveMembership.mockResolvedValue('none');

    const deps = buildSessionToolsDeps();
    const shared = await deps.listSharedWorkspaces({ actor: credentialActor(VIEWER, null) });

    expect(shared).toEqual([]);
    expect(mockListSessions).not.toHaveBeenCalled();
  });

  test('worker titles route through the ONE redaction rule, which is ALSO the addressability rule: own and deliberately-shared titles, "(private thread)" for another member\'s private one', async () => {
    mockGetDriveIdsForUser.mockResolvedValue(['drive-member']);
    mockResolveDriveMembership.mockResolvedValue('member');
    mockListSessions.mockResolvedValue([sharedSession]);
    mockListSessionConversationsBulk.mockResolvedValue(
      new Map([
        [
          'ses-shared',
          [
            { conversationId: 'conv-mine', title: 'my research', agentPageId: null, lastMessageAt: new Date('2026-08-02T00:00:00.000Z'), ownerId: VIEWER, isShared: false, viewerCanViewPage: false },
            { conversationId: 'conv-shared', title: 'team notes', agentPageId: null, lastMessageAt: null, ownerId: OTHER_OWNER, isShared: true, viewerCanViewPage: true },
            { conversationId: 'conv-private', title: 'their secret', agentPageId: null, lastMessageAt: new Date('2026-08-01T12:00:00.000Z'), ownerId: OTHER_OWNER, isShared: false, viewerCanViewPage: false },
          ],
        ],
      ]),
    );

    const deps = buildSessionToolsDeps();
    const shared = await deps.listSharedWorkspaces({ actor: credentialActor(VIEWER, null) });

    expect(shared).toHaveLength(1);
    // The COUNT is honest — every row survives redaction.
    expect(shared[0].workers).toHaveLength(3);
    expect(shared[0].workers.map((w) => w.name)).toEqual(['my research', 'team notes', '(private thread)']);
    // The real title never leaks anywhere in the redacted entry.
    expect(JSON.stringify(shared[0])).not.toContain('their secret');
    // Activity time survives redaction — the orchestration signal.
    expect(shared[0].workers[2].lastActiveAt).toBe('2026-08-01T12:00:00.000Z');
  });

  test('the redaction marker and unaddressability are the SAME predicate — a redacted row is one the verbs refuse', async () => {
    // The invariant that keeps this listing honest to an agent: it must never
    // print a name for a row the verbs would refuse, nor redact one they would
    // accept. Both read `isConversationVisibleToViewer`, so this pins the two
    // never being computed separately again.
    const { isConversationVisibleToViewer, redactConversationTitleForViewer, PRIVATE_THREAD_REDACTION } =
      await import('@pagespace/lib/agent-workspaces/redact-conversation-listing');

    for (const [isShared, viewerCanViewPage] of [[true, true], [true, false], [false, true], [false, false]]) {
      const input = {
        viewerId: VIEWER,
        workspaceOwnerId: OTHER_OWNER,
        conversation: { ownerId: OTHER_OWNER, isShared, viewerCanViewPage, title: 'their secret' },
      };
      const named = redactConversationTitleForViewer(input) !== PRIVATE_THREAD_REDACTION;
      expect(named).toBe(isConversationVisibleToViewer(input));
    }
  });

  test('the member-visible set carries its own explicit bound (100, newest activity first) — unlike the own set, nothing structural caps it', async () => {
    mockGetDriveIdsForUser.mockResolvedValue(['drive-member']);
    mockResolveDriveMembership.mockResolvedValue('member');
    const many = Array.from({ length: 150 }, (_, i) => ({
      ...sharedSession,
      workspaceId: `ses-${String(i).padStart(3, '0')}`,
      sessionId: `ses-${String(i).padStart(3, '0')}`,
      lastActiveAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
    }));
    mockListSessions.mockResolvedValue(many);
    mockListSessionConversationsBulk.mockResolvedValue(new Map());

    const deps = buildSessionToolsDeps();
    const shared = await deps.listSharedWorkspaces({ actor: credentialActor(VIEWER, null) });

    // MAX_MEMBER_VISIBLE_WORKSPACES — the documented member-visible bound.
    expect(shared).toHaveLength(100);
    // Newest activity first: the most recent 100 survive the cut.
    expect(shared[0].workspaceId).toBe('ses-149');
    expect(shared[99].workspaceId).toBe('ses-050');
  });
});

// ============================================================================
// Tests for session-tools-runtime.ts — listOwnWorkspaces
//
// OWNERSHIP IS NOT ACCESS (review finding — MAJOR).
//
// This listing filtered on `ownerId` alone, making it the one session-surface
// read with no access predicate while its sibling above ran the real gate on
// every row. `decideAgentSessionAccess` denies the OWNER of a workspace in a
// drive they have been removed from — "losing the drive loses its working
// contexts" — so an owner refused everywhere else was still handed the
// workspace's name, driveId, live sandbox status and every worker's sessionId
// by `list_sessions`' `otherWorkspaces`.
//
// Same construction as the suite above: the REAL pure decision, mocked IO.
// ============================================================================

describe('listOwnWorkspaces — owned, and separately still accessible', () => {
  const OWNER = 'user-1';

  const ownedSession = {
    workspaceId: 'ses-mine',
    sessionId: 'ses-mine',
    driveId: 'drive-a',
    ownerId: OWNER,
    name: 'my workspace',
    sandboxStatus: 'running' as const,
    createdAt: '2026-08-01T00:00:00.000Z',
    lastActiveAt: '2026-08-02T00:00:00.000Z',
    endedAt: null,
  };

  test('a workspace the caller OWNS in a drive they were removed from is dropped — the same decision that refuses the detail view refuses the listing', async () => {
    mockListSessions.mockResolvedValue([ownedSession]);
    mockResolveDriveMembership.mockResolvedValue('none');
    mockListSessionConversationsBulk.mockResolvedValue(new Map());

    const deps = buildSessionToolsDeps();
    const own = await deps.listOwnWorkspaces({ actor: credentialActor(OWNER, null) });

    expect(own).toEqual([]);
    // Nothing downstream of the gate is even asked — no worker ids fetched for
    // a workspace the caller may not see.
    expect(mockListSessionConversationsBulk).not.toHaveBeenCalled();
  });

  test('membership is resolved once per DRIVE, not once per workspace', async () => {
    mockListSessions.mockResolvedValue([
      ownedSession,
      { ...ownedSession, workspaceId: 'ses-mine-2', sessionId: 'ses-mine-2' },
      { ...ownedSession, workspaceId: 'ses-other-drive', sessionId: 'ses-other-drive', driveId: 'drive-b' },
    ]);
    mockResolveDriveMembership.mockResolvedValue('member');
    mockListSessionConversationsBulk.mockResolvedValue(new Map());

    const deps = buildSessionToolsDeps();
    const own = await deps.listOwnWorkspaces({ actor: credentialActor(OWNER, null) });

    expect(own.map((w) => w.workspaceId)).toEqual(['ses-mine', 'ses-mine-2', 'ses-other-drive']);
    expect(mockResolveDriveMembership).toHaveBeenCalledTimes(2);
    expect(mockResolveDriveMembership.mock.calls.map(([arg]) => (arg as { driveId: string }).driveId).sort())
      .toEqual(['drive-a', 'drive-b']);
  });

  test('a GLOBAL-assistant workspace (no drive) survives on ownership alone, without a membership lookup', async () => {
    mockListSessions.mockResolvedValue([{ ...ownedSession, driveId: null }]);
    mockListSessionConversationsBulk.mockResolvedValue(new Map());

    const deps = buildSessionToolsDeps();
    const own = await deps.listOwnWorkspaces({ actor: credentialActor(OWNER, null) });

    // Owner-only by construction — there is no drive to derive access from,
    // and asking for membership in `null` would be a denial, not a question.
    expect(own.map((w) => w.workspaceId)).toEqual(['ses-mine']);
    expect(mockResolveDriveMembership).not.toHaveBeenCalled();
  });

  test('the revoked drive is dropped while the caller\'s other drives still list — a denial is per-workspace, not a collapse', async () => {
    mockListSessions.mockResolvedValue([
      ownedSession,
      { ...ownedSession, workspaceId: 'ses-kept', sessionId: 'ses-kept', driveId: 'drive-b' },
    ]);
    mockResolveDriveMembership.mockImplementation(async ({ driveId }: { driveId: string }) =>
      driveId === 'drive-a' ? 'none' : 'member',
    );
    mockListSessionConversationsBulk.mockResolvedValue(new Map());

    const deps = buildSessionToolsDeps();
    const own = await deps.listOwnWorkspaces({ actor: credentialActor(OWNER, null) });

    expect(own.map((w) => w.workspaceId)).toEqual(['ses-kept']);
    expect(mockListSessionConversationsBulk).toHaveBeenCalledWith(['ses-kept'], expect.anything());
  });

  test('the bound workspace is still excluded — the detail view owns it', async () => {
    mockListSessions.mockResolvedValue([
      ownedSession,
      { ...ownedSession, workspaceId: 'ses-current', sessionId: 'ses-current' },
    ]);
    mockResolveDriveMembership.mockResolvedValue('member');
    mockListSessionConversationsBulk.mockResolvedValue(new Map());

    const deps = buildSessionToolsDeps();
    const own = await deps.listOwnWorkspaces({ actor: credentialActor(OWNER, null), excludeWorkspaceId: 'ses-current' });

    expect(own.map((w) => w.workspaceId)).toEqual(['ses-mine']);
  });
});

/**
 * `renameWorkspace` — where the rename's authorization actually lives.
 *
 * The tool factory routes; this dep decides, because deciding needs the
 * workspace ROW. It applies the same two gates, in the same order, as
 * `PATCH /api/agent-workspaces/[workspaceId]`, and collapses every denial to
 * one reason so the refusals cannot be used to enumerate workspace ids.
 */
describe('renameWorkspace — the tool surface must not be wider than the HTTP one', () => {
  const rename = (over: Record<string, unknown> = {}) =>
    buildSessionToolsDeps().renameWorkspace({
      actor: USER_1,
      workspaceId: 'ses-1',
      name: 'Deploy work',
      allowedDriveIds: [],
      ...over,
    });

  test('an owner with access renames, and gets the STORED name back', async () => {
    const result = await rename();

    expect(result).toEqual({ ok: true, name: 'Renamed' });
    expect(mockRenameSession).toHaveBeenCalledWith({ workspaceId: 'ses-1', name: 'Deploy work' });
  });

  test('a workspace that does not exist is refused without a write', async () => {
    mockFindSessionRecord.mockResolvedValue(null);

    expect(await rename()).toEqual({ ok: false, reason: 'not_found_or_denied' });
    expect(mockRenameSession).not.toHaveBeenCalled();
  });

  test("someone else's workspace is refused without a write", async () => {
    mockFindSessionRecord.mockResolvedValue({ id: 'ses-1', ownerId: 'user-2', driveId: 'drive-1' });

    expect(await rename()).toEqual({ ok: false, reason: 'not_found_or_denied' });
    expect(mockRenameSession).not.toHaveBeenCalled();
  });

  /**
   * The gate that is NOT redundant with ownership: `decideAgentSessionAccess`
   * denies the OWNER too once they lose the workspace's drive. Without this
   * check a revoked owner could still rename through the tool while every HTTP
   * route 404s them — the exact asymmetry the layout-authz suite exists for.
   */
  test('an owner whose drive access was revoked is refused', async () => {
    mockCheckSessionAccess.mockResolvedValue({ allowed: false, reason: 'drive_access_denied' });

    expect(await rename()).toEqual({ ok: false, reason: 'not_found_or_denied' });
    expect(mockRenameSession).not.toHaveBeenCalled();
  });

  /**
   * A rename IS A WRITE, so the calling credential's ceiling applies exactly as
   * it does to spawn placement: a drive-scoped token must not write to a
   * workspace in a drive it was never granted, however freely its owner may
   * reach it.
   */
  test('a drive-scoped credential cannot rename outside its drives', async () => {
    expect(await rename({ allowedDriveIds: ['drive-other'] })).toEqual({
      ok: false,
      reason: 'not_found_or_denied',
    });
    expect(mockRenameSession).not.toHaveBeenCalled();
  });

  test('a drive-scoped credential CAN rename inside its drives', async () => {
    expect(await rename({ allowedDriveIds: ['drive-1'] })).toEqual({ ok: true, name: 'Renamed' });
  });

  test('every refusal is the same refusal', async () => {
    // Asserted rather than assumed: a distinguishing reason added later would
    // turn these into an oracle over which workspace ids are real.
    mockFindSessionRecord.mockResolvedValue(null);
    const missing = await rename();

    mockFindSessionRecord.mockResolvedValue({ id: 'ses-1', ownerId: 'user-2', driveId: 'drive-1' });
    const foreign = await rename();

    mockFindSessionRecord.mockResolvedValue({ id: 'ses-1', ownerId: 'user-1', driveId: 'drive-1' });
    const outOfScope = await rename({ allowedDriveIds: ['drive-other'] });

    expect(missing).toEqual(foreign);
    expect(foreign).toEqual(outOfScope);
  });

  test('a row that vanishes between the read and the write is refused, not reported as done', async () => {
    mockRenameSession.mockResolvedValue(null);

    expect(await rename()).toEqual({ ok: false, reason: 'not_found_or_denied' });
  });
});
