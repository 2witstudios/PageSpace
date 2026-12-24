/**
 * `LOCAL_ENVS_ENABLED` gates LOCAL MACHINES ONLY.
 *
 * Driven through the flag's REAL reader (`process.env.LOCAL_ENVS_ENABLED`),
 * never an injected `isEnabled` stub — the defect these rows exist for was
 * invisible to every test that injected one, because the injected value was
 * always `true` while the deployed value is always off.
 *
 * The failing case is the one the founder's ruling exists for: a person whose
 * OWN tier cannot run a personal sandbox, but who has edit access to a PAID
 * team drive, can run code in that drive — so their global assistant must be
 * able to as well, flag or no flag. `LOCAL_ENVS_ENABLED` is about exposing
 * personal hardware; it has nothing to say about a drive's own cloud sandbox.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { mockListVisibleByOwner, mockListSpriteEnvs, mockCanRunCode, mockGetConversation, mockFindOwnImago } = vi.hoisted(() => ({
  mockGetConversation: vi.fn<() => Promise<unknown>>(),
  mockListVisibleByOwner: vi.fn(),
  mockListSpriteEnvs: vi.fn(),
  mockCanRunCode: vi.fn<(input: { userId: string; driveId?: string }) => Promise<{ ok: boolean; reason?: string }>>(),
  /** Whose built-in Imago a page is (ADR 0007): `findOwnImagoHomeDriveId(userId, pageId)`, or null for any other page. */
  mockFindOwnImago: vi.fn<(userId: string, pageId: string) => Promise<string | null>>(),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { api: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } },
}));
vi.mock('@pagespace/lib/agents/imago-reach', () => ({ imagoExcludedDriveIds: async () => new Set() }));
// The conversation row a page agent's request is resolved from (LEN-13).
vi.mock('@/lib/repositories/conversation-repository', () => ({ conversationRepository: { getConversation: mockGetConversation } }));
vi.mock('@/lib/ai/core/imago-agent-context', () => ({ findOwnImagoHomeDriveId: mockFindOwnImago }));
vi.mock('@pagespace/db/db', () => ({
  db: { query: { drives: { findFirst: async () => ({ ownerId: 'drive-owner', orgId: null }) }, users: { findFirst: async () => ({ subscriptionTier: 'pro' }) } } },
}));
vi.mock('@pagespace/lib/services/sandbox/can-run-code', async (orig) => ({
  ...(await orig<typeof import('@pagespace/lib/services/sandbox/can-run-code')>()),
  canRunCode: mockCanRunCode,
}));
vi.mock('@pagespace/lib/services/drive-envs/drive-envs-store', () => ({
  createDbDriveEnvStore: async () => ({
    findById: async (id: string) => [CLOUD_ENV, LOCAL_ROW.env].find((env) => env.id === id) ?? null,
    findLocalByEnvId: async () => LOCAL_ROW.local,
    listVisibleToGlobalAssistantByOwner: mockListVisibleByOwner,
    listSpriteEnvsInUserDrives: mockListSpriteEnvs,
  }),
}));

import { listGlobalAssistantEnvironments } from '../drive-envs-runtime';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const PAID_DRIVE = 'drive-paid';
const CLOUD_ENV = { id: 'j945few5ssv75k5ad0bowbb4', name: 'staging', substrate: 'sprite' as const, driveId: PAID_DRIVE };
const LOCAL_ROW = {
  env: { id: 'dw9jthqyaza6ga3b6m5nmpqw', visibleToGlobalAssistant: true, name: 'mac', substrate: 'local' as const, driveId: 'drive-mine' },
  local: { label: 'jono-macstudio', ownerId: 'free-tier-user', revokedAt: null, agentExceptions: [] } as Record<string, unknown>,
};

let originalFlag: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  originalFlag = process.env.LOCAL_ENVS_ENABLED;
  mockListSpriteEnvs.mockResolvedValue([CLOUD_ENV]);
  mockListVisibleByOwner.mockResolvedValue([LOCAL_ROW]);
  // The founder's case: this user's OWN tier is irrelevant; the PAID drive's
  // payer is what `canRunCode` resolves, and it passes.
  mockCanRunCode.mockResolvedValue({ ok: true });
  // No page is the requester's built-in Imago unless a test says so.
  mockFindOwnImago.mockResolvedValue(null);
});

afterEach(() => {
  if (originalFlag === undefined) delete process.env.LOCAL_ENVS_ENABLED;
  else process.env.LOCAL_ENVS_ENABLED = originalFlag;
});

describe('LOCAL_ENVS_ENABLED gates local machines only', () => {
  it('given the flag OFF (production today), should STILL list the cloud env of a drive the user can run code in', async () => {
    delete process.env.LOCAL_ENVS_ENABLED;
    const listed = await listGlobalAssistantEnvironments(credentialActor('free-tier-user', null));
    expect(listed.map((row) => row.id)).toEqual([CLOUD_ENV.id]);
    expect(listed[0]).toMatchObject({ substrate: 'sprite', driveId: PAID_DRIVE, label: 'staging' });
    // The authority is the DRIVE's, asked for that drive.
    expect(mockCanRunCode).toHaveBeenCalledWith(expect.objectContaining({ actor: expect.objectContaining({ userId: 'free-tier-user' }), driveId: PAID_DRIVE }));
  });

  it('checks cloud permission once for multiple discovery rows in the same drive', async () => {
    delete process.env.LOCAL_ENVS_ENABLED;
    const second = { ...CLOUD_ENV, id: 'dmy4yjbhu8ga9am5wv82cx1w', name: 'release' };
    mockListSpriteEnvs.mockResolvedValue([CLOUD_ENV, second]);
    const listed = await listGlobalAssistantEnvironments(credentialActor('free-tier-user', null));
    expect(listed.map(({ id }) => id)).toEqual([CLOUD_ENV.id, second.id]);
    expect(mockCanRunCode).toHaveBeenCalledOnce();
  });

  it('given the flag OFF, a visible LOCAL machine should be neither listed nor even read', async () => {
    delete process.env.LOCAL_ENVS_ENABLED;
    const listed = await listGlobalAssistantEnvironments(credentialActor('free-tier-user', null));
    expect(listed.some((row) => row.substrate === 'local')).toBe(false);
    // Nothing about someone's personal hardware is read while the opt-in is off.
    expect(mockListVisibleByOwner).not.toHaveBeenCalled();
  });

  it('given the flag ON, should list BOTH the cloud env and the visible local machine', async () => {
    process.env.LOCAL_ENVS_ENABLED = 'true';
    const listed = await listGlobalAssistantEnvironments(credentialActor('free-tier-user', null));
    expect(listed.map((row) => row.substrate).sort()).toEqual(['local', 'sprite']);
  });

  it('the cloud half still answers to canRunCode — a VIEWER in that drive gets nothing, flag or no flag', async () => {
    mockCanRunCode.mockResolvedValue({ ok: false, reason: 'insufficient_role' });
    for (const flag of [undefined, 'true']) {
      if (flag === undefined) delete process.env.LOCAL_ENVS_ENABLED;
      else process.env.LOCAL_ENVS_ENABLED = flag;
      const listed = await listGlobalAssistantEnvironments(credentialActor('viewer', null));
      expect(listed.some((row) => row.substrate === 'sprite'), `flag=${flag}`).toBe(false);
    }
  });
});

/**
 * LEN-13 / LEN-14 — per-agent exceptions are enforced where reach is decided.
 * No access means the assistant can neither list nor address the computer, and
 * gets the same answer it gets for a computer it cannot see. Ask me is NOT
 * reach: that exception is the mark the signing path puts on a grant.
 */
describe('LEN-13 / LEN-14 — per-agent exceptions in the reach decision', () => {
  const ACTOR = credentialActor('free-tier-user', null);
  /** The list path reads `listVisibleToGlobalAssistantByOwner`; the address path reads `findLocalByEnvId`. Both must see the same row. */
  const withExceptions = (agentExceptions: unknown) => {
    (LOCAL_ROW.local as Record<string, unknown>).agentExceptions = agentExceptions;
    mockListVisibleByOwner.mockResolvedValue([{ ...LOCAL_ROW }]);
  };

  beforeEach(() => {
    process.env.LOCAL_ENVS_ENABLED = 'true';
  });

  it('LEN-14: an assistant with No access can neither LIST nor ADDRESS the computer', async () => {
    withExceptions([{ agent: 'global', level: 'no_access' }]);
    expect((await listGlobalAssistantEnvironments(ACTOR)).some((row) => row.substrate === 'local')).toBe(false);
    const { resolveAssistantEnvironment } = await import('../assistant-environment-policy');
    expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id)).toBeNull();
    // The cloud env of the paid drive is untouched: the exception names one computer and one assistant.
    expect((await listGlobalAssistantEnvironments(ACTOR)).map((row) => row.id)).toEqual([CLOUD_ENV.id]);
  });

  it('LEN-13: No access for ONE agent page applies to that page alone — the global assistant still lists and addresses the computer', async () => {
    withExceptions([{ agent: 'page', pageId: 'page-1', level: 'no_access' }]);
    const { resolveAssistantEnvironment } = await import('../assistant-environment-policy');
    const origin = { agentPageId: 'page-1' };
    expect((await listGlobalAssistantEnvironments(ACTOR, origin)).some((row) => row.substrate === 'local')).toBe(false);
    expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id, origin)).toBeNull();
    expect((await listGlobalAssistantEnvironments(ACTOR)).some((row) => row.substrate === 'local')).toBe(true);
    expect((await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id))).toMatchObject({ id: LOCAL_ROW.env.id, substrate: 'local' });
    // Another page is not the one named.
    expect((await listGlobalAssistantEnvironments(ACTOR, { agentPageId: 'page-2' })).some((row) => row.substrate === 'local')).toBe(true);
  });

  it('LEN-13: a page agent that names only its CONVERSATION is still cut off — the page is read from the conversation row, as the signing step reads it', async () => {
    withExceptions([{ agent: 'page', pageId: 'page-1', level: 'no_access' }]);
    mockGetConversation.mockResolvedValue({ type: 'page', contextId: 'page-1' });
    const { resolveAssistantEnvironment } = await import('../assistant-environment-policy');
    // The callers that inject the environment block and the approval tool into a page agent's turn
    // know the conversation and not the page. Until a review, they were read as the global assistant.
    expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id, { conversationId: 'conv-page-1' })).toBeNull();
    expect((await listGlobalAssistantEnvironments(ACTOR, { conversationId: 'conv-page-1' })).some((row) => row.substrate === 'local')).toBe(false);
    // The same cut-off, answered either way.
    expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id, { agentPageId: 'page-1' })).toBeNull();
    // A global conversation is the global assistant, which this exception does not name.
    mockGetConversation.mockResolvedValue({ type: 'global', contextId: null });
    expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id, { conversationId: 'conv-global' })).toMatchObject({ substrate: 'local' });
  });

  it('LEN-13: "Your assistant" is the built-in Imago too — its conversation is a PAGE conversation, and the global exception cuts it off, by conversation and by page (ADR 0007: Imago stands in for the global assistant)', async () => {
    withExceptions([{ agent: 'global', level: 'no_access' }]);
    // The requester's own Imago page; nobody else's.
    mockFindOwnImago.mockImplementation(async (userId: string, pageId: string) => (userId === 'free-tier-user' && pageId === 'imago-page' ? 'home-drive' : null));
    mockGetConversation.mockResolvedValue({ type: 'page', contextId: 'imago-page' });
    const { resolveAssistantEnvironment } = await import('../assistant-environment-policy');
    // Until this row, Imago was answered as an ordinary page agent, so "Your assistant → No access" never reached it.
    expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id, { conversationId: 'conv-imago' })).toBeNull();
    expect((await listGlobalAssistantEnvironments(ACTOR, { conversationId: 'conv-imago' })).some((row) => row.substrate === 'local')).toBe(false);
    // A caller that already knows the page — the tool-call path — is answered the same way.
    expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id, { agentPageId: 'imago-page' })).toBeNull();
    expect((await listGlobalAssistantEnvironments(ACTOR, { agentPageId: 'imago-page' })).some((row) => row.substrate === 'local')).toBe(false);
    // Someone else's Imago page is an ordinary page: the global exception does not name it.
    mockGetConversation.mockResolvedValue({ type: 'page', contextId: 'someone-elses-imago' });
    expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id, { conversationId: 'conv-other' })).toMatchObject({ substrate: 'local' });
  });

  it('LEN-13: when the lookup that says whether a page is the requester’s Imago FAILS, reach fails closed for a computer that carries exceptions, and touches nothing for one that carries none', async () => {
    withExceptions([{ agent: 'page', pageId: 'page-1', level: 'no_access' }]);
    mockGetConversation.mockResolvedValue({ type: 'page', contextId: 'page-9' });
    mockFindOwnImago.mockRejectedValue(new Error('db down'));
    const { resolveAssistantEnvironment } = await import('../assistant-environment-policy');
    expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id, { conversationId: 'conv-1' })).toBeNull();
    withExceptions([]);
    expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id, { conversationId: 'conv-1' })).toMatchObject({ substrate: 'local' });
  });

  it('LEN-30: a conversation no exception can name — a drive chat, an API thread with no page — FAILS CLOSED for a computer carrying exceptions (any list, not only one naming the global assistant), here as at the signing step, and touches nothing for one with none', async () => {
    const { resolveAssistantEnvironment } = await import('../assistant-environment-policy');
    for (const conversation of [{ type: 'drive', contextId: 'drive-1' }, { type: 'client', contextId: 'drive-1', agentPageId: null }]) {
      mockGetConversation.mockResolvedValue(conversation);
      for (const exceptions of [[{ agent: 'global', level: 'no_access' }], [{ agent: 'page', pageId: 'page-9', level: 'ask_me' }]] as const) {
        withExceptions([...exceptions]);
        expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id, { conversationId: 'conv-unnamed' }), JSON.stringify({ conversation, exceptions })).toBeNull();
      }
      withExceptions([]);
      expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id, { conversationId: 'conv-unnamed' }), JSON.stringify(conversation)).toMatchObject({ substrate: 'local' });
    }
  });

  it('LEN-13: a conversation that cannot be read FAILS CLOSED for a computer that carries exceptions, and touches nothing for one that carries none', async () => {
    withExceptions([{ agent: 'page', pageId: 'page-1', level: 'no_access' }]);
    const { resolveAssistantEnvironment } = await import('../assistant-environment-policy');
    mockGetConversation.mockResolvedValue(null);
    expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id, { conversationId: 'conv-missing' })).toBeNull();
    mockGetConversation.mockRejectedValue(new Error('the conversation read failed'));
    expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id, { conversationId: 'conv-1' })).toBeNull();
    withExceptions([]);
    expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id, { conversationId: 'conv-1' })).toMatchObject({ substrate: 'local' });
  });

  it('LEN-14: Ask me is not reach — on a Full access computer the assistant still lists and addresses it; holding its request for a click is the signing path\'s mark', async () => {
    withExceptions([{ agent: 'global', level: 'ask_me' }]);
    expect((await listGlobalAssistantEnvironments(ACTOR)).some((row) => row.substrate === 'local')).toBe(true);
    const { resolveAssistantEnvironment } = await import('../assistant-environment-policy');
    expect(await resolveAssistantEnvironment(ACTOR, LOCAL_ROW.env.id)).toMatchObject({ substrate: 'local' });
  });

  it('LEN-13: a stored list that is present and does not parse REFUSES the computer — nothing is widened by a row that cannot be read', async () => {
    withExceptions([{ agent: 'global', level: 'full_access' }]);
    expect((await listGlobalAssistantEnvironments(ACTOR)).some((row) => row.substrate === 'local')).toBe(false);
    withExceptions('nope');
    expect((await listGlobalAssistantEnvironments(ACTOR)).some((row) => row.substrate === 'local')).toBe(false);
  });

  it('LEN-13: a computer with no exceptions, or none stored at all, is reachable as before', async () => {
    withExceptions([]);
    expect((await listGlobalAssistantEnvironments(ACTOR)).some((row) => row.substrate === 'local')).toBe(true);
    withExceptions(undefined);
    expect((await listGlobalAssistantEnvironments(ACTOR)).some((row) => row.substrate === 'local')).toBe(true);
  });
});

describe('assistantIsAskedFirst — do commands from this conversation wait for approval here', () => {
  const ACTOR = credentialActor('free-tier-user', null);
  const asked = async (local: Record<string, unknown>, envId = LOCAL_ROW.env.id) => {
    Object.assign(LOCAL_ROW.local, { agentExceptions: [], accessLevel: null, effectiveAccessLevel: null, ...local });
    const { assistantIsAskedFirst } = await import('../assistant-environment-policy');
    return assistantIsAskedFirst(ACTOR.userId, 'conv-1', envId);
  };
  beforeEach(() => {
    process.env.LOCAL_ENVS_ENABLED = 'true';
    mockGetConversation.mockResolvedValue({ type: 'global', contextId: null });
  });

  it('is not asked only when Full access is stored, confirmed by the machine, and not lowered for this assistant', async () => {
    const full = { accessLevel: 'full_access', effectiveAccessLevel: 'full_access' };
    expect(await asked(full)).toBe(false);
    expect(await asked({ ...full, agentExceptions: [{ agent: 'page', pageId: 'page-9', level: 'ask_me' }] })).toBe(false);
    expect(await asked({ ...full, agentExceptions: [{ agent: 'global', level: 'ask_me' }] })).toBe(true);
    expect(await asked({ accessLevel: 'ask_me', effectiveAccessLevel: 'full_access' })).toBe(true);
    expect(await asked({ accessLevel: 'full_access', effectiveAccessLevel: 'ask_me' })).toBe(true);
    expect(await asked({ accessLevel: 'full_access' })).toBe(true);
    expect(await asked({})).toBe(true);
  });

  it('is never asked on a cloud environment, and counts as asked where the assistant is cut off or cannot be named', async () => {
    expect(await asked({}, CLOUD_ENV.id)).toBe(false);
    expect(await asked({ accessLevel: 'full_access', effectiveAccessLevel: 'full_access', agentExceptions: [{ agent: 'global', level: 'no_access' }] })).toBe(true);
    mockGetConversation.mockResolvedValue(null);
    expect(await asked({ accessLevel: 'full_access', effectiveAccessLevel: 'full_access', agentExceptions: [{ agent: 'page', pageId: 'page-9', level: 'ask_me' }] })).toBe(true);
  });

  it('is decided for a page agent by its own exception, whatever the assistant may reach', async () => {
    mockGetConversation.mockResolvedValue({ type: 'page', contextId: 'page-1' });
    const full = { accessLevel: 'full_access', effectiveAccessLevel: 'full_access' };
    expect(await asked(full)).toBe(false);
    expect(await asked({ ...full, agentExceptions: [{ agent: 'global', level: 'ask_me' }] })).toBe(false);
    expect(await asked({ ...full, agentExceptions: [{ agent: 'page', pageId: 'page-1', level: 'ask_me' }] })).toBe(true);
  });
});
