import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ============================================================================
// Exposure eligibility delegates to the CENTRALIZED actor-aware capability
// (canRunCodeForSession → canRunCode: kill switch + payer tier + the
// requester's drive edit access), with the bound session's coordinates when
// the conversation has one (review #2326, codex round 9). These tests pin the
// coordinate plumbing — the capability's own legs are tested where it lives.
// ============================================================================

const { mockCanRunCodeForSession, mockFindSessionForConversation, mockIsCodeExecutionEnabled, mockResolveAssistantEnvironment } = vi.hoisted(() => ({
  mockIsCodeExecutionEnabled: vi.fn(() => true),
  mockResolveAssistantEnvironment: vi.fn(),
  mockCanRunCodeForSession: vi.fn(),
  mockFindSessionForConversation: vi.fn(),
}));

vi.mock('@pagespace/lib/services/agent-workspaces/agent-workspace-tenant', () => ({
  canRunCodeForSession: mockCanRunCodeForSession,
}));
vi.mock('@/lib/agent-workspaces/agent-workspaces-runtime', () => ({
  findSessionForConversation: mockFindSessionForConversation,
}));

vi.mock('@pagespace/lib/agents/imago-reach', () => ({ imagoExcludedDriveIds: async () => new Set<string>() }));
vi.mock('../user-assistant-identity', () => ({
  resolveUserAssistantIdentity: async (_actor: unknown, conversationId?: string) => conversationId === 'conv-3' ? { homeDriveId: 'home-1' } : null,
}));
vi.mock('@pagespace/lib/services/sandbox/can-run-code', () => ({ isCodeExecutionEnabled: mockIsCodeExecutionEnabled }));
vi.mock('@/lib/drive-envs/assistant-environment-policy', () => ({ resolveAssistantEnvironment: mockResolveAssistantEnvironment }));
vi.mock('@/lib/drive-envs/drive-envs-runtime', () => ({ listGlobalAssistantEnvironments: async () => [] }));

import {
  resolveSandboxToolEligibility,
  resolveSandboxToolEligibilityForConversation,
} from '../sandbox-tool-eligibility';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const ACTOR = credentialActor('actor-1', null);
const IMAGO = { imagoHomeDriveId: 'home-1' };

describe('resolveSandboxToolEligibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes the requester as BOTH actor and (driveless-fallback) owner, with the surface drive', async () => {
    mockCanRunCodeForSession.mockResolvedValue(true);
    const result = await resolveSandboxToolEligibility('drive-1', ACTOR);
    expect(result).toBe(true);
    expect(mockCanRunCodeForSession).toHaveBeenCalledWith({ actor: expect.objectContaining({ userId: 'actor-1' }), driveId: 'drive-1', ownerId: 'actor-1' });
  });

  it('propagates a capability denial (viewer role, free payer, or kill switch — one gate, all legs)', async () => {
    mockCanRunCodeForSession.mockResolvedValue(false);
    await expect(resolveSandboxToolEligibility(null, ACTOR)).resolves.toBe(false);
  });
});

describe('resolveSandboxToolEligibilityForConversation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('a BOUND conversation authorizes the requester against the session coordinates, whatever the surface', async () => {
    mockFindSessionForConversation.mockResolvedValue({ id: 'ses-1', driveId: 'session-drive', ownerId: 'session-owner', envId: null });
    mockCanRunCodeForSession.mockResolvedValue(true);
    const result = await resolveSandboxToolEligibilityForConversation('conv-1', 'page', ACTOR);
    expect(result).toBe(true);
    expect(mockCanRunCodeForSession).toHaveBeenCalledWith({ actor: expect.objectContaining({ userId: 'actor-1' }), driveId: 'session-drive', ownerId: 'session-owner' });
  });

  it('an UNBOUND PAGE conversation is never eligible — acquire answers no_session for it (codex round 14)', async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockCanRunCodeForSession.mockResolvedValue(true);
    const result = await resolveSandboxToolEligibilityForConversation('conv-2', 'page', ACTOR);
    expect(result).toBe(false);
    // The capability is not even consulted: no session can exist to act in.
    expect(mockCanRunCodeForSession).not.toHaveBeenCalled();
  });

  it("an UNBOUND assistant conversation uses the person's Home drive with the requester as owner", async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    mockCanRunCodeForSession.mockResolvedValue(true);
    await resolveSandboxToolEligibilityForConversation('conv-3', IMAGO, ACTOR);
    expect(mockCanRunCodeForSession).toHaveBeenCalledWith({ actor: expect.objectContaining({ userId: 'actor-1' }), driveId: 'home-1', ownerId: 'actor-1' });
  });

  it('no conversation id skips the session lookup and cannot prove assistant eligibility', async () => {
    mockCanRunCodeForSession.mockResolvedValue(false);
    await expect(resolveSandboxToolEligibilityForConversation(undefined, IMAGO, ACTOR)).resolves.toBe(false);
    expect(mockFindSessionForConversation).not.toHaveBeenCalled();
    expect(mockCanRunCodeForSession).not.toHaveBeenCalled();
  });

  it('no conversation id on a PAGE surface is not eligible without any lookups', async () => {
    const result = await resolveSandboxToolEligibilityForConversation(undefined, 'page', ACTOR);
    expect(result).toBe(false);
    expect(mockFindSessionForConversation).not.toHaveBeenCalled();
    expect(mockCanRunCodeForSession).not.toHaveBeenCalled();
  });
});

describe("a free payer's Home env", () => {
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', 'true');
    mockIsCodeExecutionEnabled.mockReturnValue(true);
    // The plan covers a run only when the session's env is named, i.e. when it is Home.
    mockCanRunCodeForSession.mockImplementation(async ({ envId }: { envId?: string | null }) => envId === 'env-home');
  });

  const page = (envId: string | null) => {
    mockFindSessionForConversation.mockResolvedValue({ id: 'ses-1', driveId: 'd', ownerId: 'actor-1', envId });
    return resolveSandboxToolEligibilityForConversation('conv-1', 'page', ACTOR);
  };

  it("a page agent's session is 'home' in Home and ineligible anywhere else", async () => {
    expect(await page('env-home')).toBe('home');
    expect(await page('env-other')).toBe(false);
    expect(await page(null)).toBe(false);
  });

  it("an assistant bound to Home is 'home'", async () => {
    mockFindSessionForConversation.mockResolvedValue({ id: 'ses-1', driveId: 'd', ownerId: 'actor-1', envId: 'env-home' });
    mockResolveAssistantEnvironment.mockResolvedValue({ id: 'env-home', homeEnvId: 'env-home' });
    expect(await resolveSandboxToolEligibilityForConversation('conv-3', IMAGO, ACTOR)).toBe('home');
  });

  it("an unbound assistant is 'home', because its first call opens Home, unless code execution is off", async () => {
    mockFindSessionForConversation.mockResolvedValue(null);
    expect(await resolveSandboxToolEligibilityForConversation('conv-3', IMAGO, ACTOR)).toBe('home');
    mockIsCodeExecutionEnabled.mockReturnValue(false);
    expect(await resolveSandboxToolEligibilityForConversation('conv-3', IMAGO, ACTOR)).toBe(false);
  });

  it.each([undefined, 'false'])('given the operator switch %j, an unbound assistant is offered no compute tools', async (value) => {
    mockFindSessionForConversation.mockResolvedValue(null);
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', value);
    expect(await resolveSandboxToolEligibilityForConversation('conv-3', IMAGO, ACTOR)).toBe(false);
  });
});
