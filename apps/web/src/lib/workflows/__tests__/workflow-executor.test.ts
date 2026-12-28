import { describe, test, expect, beforeEach, vi } from 'vitest';
import { automationActor, inDrives } from '@pagespace/lib/permissions/access-actor';

// ============================================================================
// Tests for workflow-executor.ts
// ============================================================================

const {
  mockSelectWhere,
  mockSelectFrom,
  mockSelect,
  mockResolvePageAgentIntegrationTools,
  mockInsert,
  mockInsertValues,
  mockOnConflictDoNothing,
  mockInsertReturning,
  mockUpdate,
  mockUpdateSet,
  mockUpdateWhere,
  mockDelete,
  mockDeleteWhere,
  mockToolExecute,
  mockResolveSandboxToolEligibility,
} = vi.hoisted(() => ({
  mockSelectWhere: vi.fn(),
  mockSelectFrom: vi.fn(),
  mockSelect: vi.fn(),
  mockResolvePageAgentIntegrationTools: vi.fn(),
  mockInsert: vi.fn(),
  mockInsertValues: vi.fn(),
  mockOnConflictDoNothing: vi.fn(),
  mockInsertReturning: vi.fn(),
  mockUpdate: vi.fn(),
  mockUpdateSet: vi.fn(),
  mockUpdateWhere: vi.fn(),
  mockDelete: vi.fn(),
  mockDeleteWhere: vi.fn(),
  mockToolExecute: vi.fn(),
  mockResolveSandboxToolEligibility: vi.fn(),
}));

vi.mock('@pagespace/lib/services/trashed-drive-workflows', () => ({ agentsInTrashedDrives: async () => new Set() }));
vi.mock('@/lib/ai/core/sandbox-tool-eligibility', () => ({
  resolveSandboxToolEligibility: (...args: unknown[]) => mockResolveSandboxToolEligibility(...args),
}));

// The run-scoped session mint for sandbox-capable runs (review #2326) — the
// executor spawns a real session + bound conversation before generateText and
// ends it in finally. Stubbed here: this suite covers filtering/context
// wiring, not session lifecycle (spawn refusal degrades to no sandbox tools,
// which the default ok:false below exercises without a DB).
const { mockSpawnSession, mockCreateConversationInSession, mockEndSession } = vi.hoisted(() => ({
  // Untyped vi.fn(): implementations live in beforeEach (resetAllMocks wipes
  // them), and the loose type lets tests resolve either spawn-result variant.
  mockSpawnSession: vi.fn(),
  mockCreateConversationInSession: vi.fn(),
  mockEndSession: vi.fn(),
}));
vi.mock('@/lib/agent-workspaces/agent-workspaces-runtime', () => ({
  spawnSession: mockSpawnSession,
  createConversationInSession: mockCreateConversationInSession,
  endSession: mockEndSession,
}));

vi.mock('@pagespace/db/db', () => ({
  db: {
    select: mockSelect,
    insert: mockInsert,
    update: mockUpdate,
    delete: mockDelete,
    query: { taskItems: { findFirst: vi.fn() }, taskLists: { findFirst: vi.fn() } },
  },
}));
vi.mock('@pagespace/db/schema/workflow-runs', () => ({
  workflowRuns: { id: 'id', workflowId: 'workflowId', status: 'status' },
}));
vi.mock('@pagespace/db/schema/workflow-run-steps', () => ({
  workflowRunSteps: { id: 'id', runId: 'runId', position: 'position', status: 'status' },
}));
vi.mock('@/lib/ai/core/deterministic-tools', async () => {
  const { z } = await import('zod');
  return {
    DETERMINISTIC_TOOL_ALLOWLIST: ['insert_content', 'send_channel_message'] as const,
    getDeterministicTools: () => ({
      insert_content: {
        inputSchema: z.object({
          pageId: z.string(),
          anchor: z.string(),
          content: z.string(),
          position: z.enum(['before', 'after']),
        }),
        execute: mockToolExecute,
      },
    }),
  };
});
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
  and: vi.fn(),
  inArray: vi.fn(),
}));
vi.mock('@pagespace/db/schema/auth', () => ({
  users: { id: 'id', name: 'name' },
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', isTrashed: 'isTrashed', title: 'title', content: 'content', parentId: 'parentId', driveId: 'driveId' },
  drives: { id: 'id' },
}));
vi.mock('@pagespace/db/schema/tasks', () => ({
  taskItems: { id: 'id' },
  taskLists: { id: 'id', pageId: 'pageId' },
  taskAssignees: { taskId: 'taskId', userId: 'userId', agentPageId: 'agentPageId' },
  taskStatusConfigs: { taskListId: 'taskListId', slug: 'slug' },
}));

vi.mock('ai', () => ({
  generateText: vi.fn(),
  convertToModelMessages: vi.fn((msgs) => msgs),
  stepCountIs: vi.fn(() => () => false),
  hasToolCall: vi.fn(() => () => false),
  tool: vi.fn((config) => config),
}));

vi.mock('@paralleldrive/cuid2', () => ({
  createId: vi.fn(() => 'mock-id'),
  init: vi.fn(() => vi.fn(() => 'test-cuid')),
}));

// The pro-model gate for the funder's tier (WAL-8, POL-8). Default: entitled.
const modelEntitlement = vi.hoisted(() => vi.fn(async (_input: { userId: string; provider: string; model: string; spend: unknown }) => ({ allowed: true } as { allowed: true } | { allowed: false; reason: 'provider_admin_only' | 'subscription_required' })));
vi.mock('@/lib/ai/core/model-entitlement', () => ({
  modelEntitlement,
  MODEL_ENTITLEMENT_MESSAGES: { provider_admin_only: 'admin only', subscription_required: 'This model is available on paid plans, and whoever pays for this run is not on one.' },
}));
vi.mock('@/lib/ai/core/provider-factory', () => ({
  createAIProvider: vi.fn(),
  isProviderError: vi.fn(),
}));
vi.mock('@/lib/ai/core/ai-tools', () => ({
  pageSpaceTools: {
    list_pages: { name: 'list_pages' },
    create_page: { name: 'create_page' },
    search_pages: { name: 'search_pages' },
    bash: { name: 'bash' },
    spawn_session: { name: 'spawn_session' },
    browser_login: { name: 'browser_login' },
  },
}));
// Saved sign-ins (slice 4c): whether the run's person let scheduled runs on this agent reuse one.
const mockSchedulableSavedSession = vi.hoisted(() => vi.fn(async () => false));
vi.mock('@/lib/agent-accounts/account-authority-client', () => ({ getAccountAuthority: () => ({ hasSchedulableSavedSession: mockSchedulableSavedSession }) }));
vi.mock('@/lib/ai/core/timestamp-utils', () => ({
  buildTimestampSystemPrompt: vi.fn(() => 'Timestamp: now'),
}));
vi.mock('@/lib/ai/core/ai-providers-config', () => ({
  DEFAULT_PROVIDER: 'openai',
  DEFAULT_MODEL: 'openai/gpt-5.4-nano',
}));

vi.mock('@/lib/repositories/message-repository', () => ({
  messageRepository: {
    savePageMessage: vi.fn().mockResolvedValue({ saved: true, rev: 1 }),
  },
}));

// Every run that does NOT bind a session conversation mints a plain page
// conversation here, so the run's messages have a real parent row (#2686).
const { mockCreateConversation } = vi.hoisted(() => ({ mockCreateConversation: vi.fn() }));

// Wallets are dark in every test unless one turns them on (SPEND-6 fail-closed cases).
const walletFlags = vi.hoisted(() => ({ billingEnabled: false }));
vi.mock('@pagespace/lib/deployment-mode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/deployment-mode')>()),
  isBillingEnabled: () => walletFlags.billingEnabled,
}));
vi.mock('@/lib/repositories/conversation-repository', () => ({
  conversationRepository: { createConversation: mockCreateConversation },
}));

vi.mock('@/lib/ai/core/integration-tool-resolver', () => ({
  resolvePageAgentIntegrationTools: mockResolvePageAgentIntegrationTools,
}));

// POL-9: the executor asks the drive's org whether agents may run on their own; the default here is no org.
const getDrivePolicies = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/lib/organizations/policy-reader', () => ({ getDrivePolicies }));

// [D-OW-36] The executor re-reads who the workflow runs as inside its claim; unset here = the row is gone (runs as before).
const readWorkflowOwnership = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/lib/organizations/automation-ownership', () => ({ readWorkflowOwnership }));

vi.mock('@pagespace/lib/monitoring/ai-monitoring', () => ({
  AIMonitoring: { trackUsage: vi.fn() },
}));

vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
  canUserViewPage: async () => true,
  getBatchPagePermissions: async (_actor: unknown, pageIds: string[]) =>
    new Map(pageIds.map((id) => [id, { canView: true, canEdit: false, canShare: false, canDelete: false }])),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
    loggers: {
    api: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  },
  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));

import { executeWorkflow, type WorkflowExecutionInput } from '../workflow-executor';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { generateText } from 'ai';
import { createAIProvider, isProviderError } from '@/lib/ai/core/provider-factory';
import { messageRepository } from '@/lib/repositories/message-repository';
import { createId } from '@paralleldrive/cuid2';
import { AIMonitoring } from '@pagespace/lib/monitoring/ai-monitoring';
import { DEFAULT_ORG_POLICIES } from '@pagespace/lib/organizations/policies-core';
import { BYOK_REFUSALS, byokErrorResponse } from '@/lib/ai/core/plane-inference-fetch';

const createInputFixture = (overrides: Partial<WorkflowExecutionInput> = {}): WorkflowExecutionInput => ({
  workflowId: 'wf_1',
  workflowName: 'Test Workflow',
  driveId: 'drive_abc',
  createdBy: 'user_123',
  agentPageId: 'agent_1',
  prompt: 'Generate a report',
  contextPageIds: [],
  instructionPageId: null,
  timezone: 'UTC',
  source: { table: 'cron', id: null, triggerAt: null },
  ...overrides,
});

const mockAgent = {
  id: 'agent_1',
  type: 'AI_CHAT',
  isTrashed: false,
  title: 'Report Agent',
  systemPrompt: 'You are a report generator.',
  includeDrivePrompt: false,
  aiProvider: 'openai',
  aiModel: 'openai/gpt-5.4-nano',
  enabledTools: ['list_pages', 'create_page'],
  driveId: 'drive_abc',
};

const mockDrive = {
  id: 'drive_abc',
  name: 'Test Drive',
  slug: 'test-drive',
  drivePrompt: null,
  publishSubdomain: null,
};

const mockProviderResult = {
  model: { id: 'mock-model' },
  provider: 'openai',
  modelName: 'openai/gpt-5.4-nano',
};

function setupSelectChain(...results: unknown[][]) {
  let callIdx = 0;
  mockSelectWhere.mockImplementation(async () => {
    const result = results[callIdx] ?? [];
    callIdx++;
    return result;
  });
  mockSelect.mockReturnValue({ from: mockSelectFrom });
  mockSelectFrom.mockReturnValue({ where: mockSelectWhere });
}

describe('executeWorkflow', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // Billing off by default: the SPEND-6 unreserved-run skip would otherwise
    // pre-empt every configuration-validation test. The gate tests below turn
    // it on explicitly ("with wallets on").
    walletFlags.billingEnabled = false;
    modelEntitlement.mockResolvedValue({ allowed: true });
    // resetAllMocks wipes implementations — restore the session-mint defaults
    // (spawn refused ⇒ the executor degrades to running without sandbox tools).
    mockSpawnSession.mockResolvedValue({ ok: false, reason: 'spawn_failed' });
    mockCreateConversationInSession.mockResolvedValue(undefined);
    mockCreateConversation.mockResolvedValue('created');
    mockEndSession.mockResolvedValue({ ok: true });
    getDrivePolicies.mockResolvedValue(null);
    vi.mocked(isProviderError).mockReturnValue(false);
    vi.mocked(createAIProvider).mockResolvedValue(mockProviderResult as never);
    mockResolvePageAgentIntegrationTools.mockResolvedValue({});
    mockResolveSandboxToolEligibility.mockResolvedValue(true);
    vi.mocked(generateText).mockResolvedValue({
      text: 'Report complete',
      steps: [{ text: 'Report complete', toolCalls: [{}] }],
      usage: { inputTokens: 100, outputTokens: 50 },
      totalUsage: { inputTokens: 100, outputTokens: 50 },
    } as never);

    // Default workflow_runs claim: succeeds with a fake run id.
    // Tests that exercise claim-conflict reset mockInsertReturning explicitly.
    mockInsert.mockReturnValue({ values: mockInsertValues });
    mockInsertValues.mockReturnValue({ onConflictDoNothing: mockOnConflictDoNothing });
    mockOnConflictDoNothing.mockReturnValue({ returning: mockInsertReturning });
    mockInsertReturning.mockResolvedValue([{ id: 'run_1' }]);

    mockUpdate.mockReturnValue({ set: mockUpdateSet });
    mockUpdateSet.mockReturnValue({ where: mockUpdateWhere });
    mockUpdateWhere.mockResolvedValue(undefined);
  });

  test('missing agent page returns error', async () => {
    setupSelectChain([]);

    const result = await executeWorkflow(createInputFixture());

    expect(result.success).toBe(false);
    expect(result.error).toBe('Agent page not found');
    expect(generateText).not.toHaveBeenCalled();
  });

  test('trashed agent page returns error', async () => {
    setupSelectChain([{ ...mockAgent, isTrashed: true }]);

    const result = await executeWorkflow(createInputFixture());

    expect(result.success).toBe(false);
    expect(result.error).toBe('Agent page is in trash');
  });

  test('non-AI_CHAT agent returns error', async () => {
    setupSelectChain([{ ...mockAgent, type: 'DOCUMENT' }]);

    const result = await executeWorkflow(createInputFixture());

    expect(result.success).toBe(false);
    expect(result.error).toBe('Agent page is not an AI_CHAT type');
  });

  test('missing drive returns error', async () => {
    setupSelectChain([mockAgent], []);

    const result = await executeWorkflow(createInputFixture());

    expect(result.success).toBe(false);
    expect(result.error).toBe('Drive not found');
  });

  test('AI provider error returns error', async () => {
    setupSelectChain([mockAgent], [mockDrive]);
    vi.mocked(isProviderError).mockReturnValue(true);
    vi.mocked(createAIProvider).mockResolvedValue({ error: 'No API key' } as never);

    const result = await executeWorkflow(createInputFixture());

    expect(result.success).toBe(false);
    expect(result.error).toContain('AI provider error');
  });

  test('POL-8 (partial) the workflow\'s drive is named to the provider factory, and an org-policy refusal fails the run with the policy message', async () => {
    setupSelectChain([mockAgent], [mockDrive]);
    vi.mocked(isProviderError).mockReturnValue(true);
    vi.mocked(createAIProvider).mockResolvedValue({ error: "This organization doesn't allow that AI model.", status: 403, code: 'org_policy', policy: 'modelAllowlist' } as never);
    const input = createInputFixture();

    const result = await executeWorkflow(input);

    expect(vi.mocked(createAIProvider)).toHaveBeenCalledWith(input.createdBy, expect.anything(), { driveId: input.driveId });
    expect(result.success).toBe(false);
    expect(result.error).toContain("doesn't allow that AI model");
  });

  test('POL-8 (partial) WAL-8 (partial) the pro-model gate takes the run\'s funder tier on its spend: a model the funder is not entitled to fails the run before any model call', async () => {
    setupSelectChain([mockAgent], [mockDrive]);
    vi.mocked(isProviderError).mockReturnValue(false);
    vi.mocked(createAIProvider).mockResolvedValue({ model: {}, provider: 'openai', modelName: 'openai/gpt-6-sol' } as never);
    modelEntitlement.mockResolvedValueOnce({ allowed: false, reason: 'subscription_required' });
    const input = createInputFixture();

    const result = await executeWorkflow(input);

    expect(modelEntitlement).toHaveBeenCalledWith({ userId: input.createdBy, provider: 'openai', model: 'openai/gpt-6-sol', spend: { kind: 'automation', driveId: input.driveId }, ownKey: false });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('paid plans') });
  });

  describe('the org autonomy policy', () => {
    const off = () => getDrivePolicies.mockResolvedValue({ orgId: 'org-1', policies: { ...DEFAULT_ORG_POLICIES, agentsAutonomous: false } });
    const fire = (table: 'cron' | 'manual' | 'taskTriggers' | 'calendarTriggers' | 'webhookTriggers') => {
      const base = createInputFixture();
      return { ...base, source: { table, id: table === 'cron' || table === 'manual' ? null : 'trig-1', triggerAt: table === 'manual' ? null : new Date() } as WorkflowExecutionInput['source'] };
    };

    test.each(['cron', 'taskTriggers', 'calendarTriggers', 'webhookTriggers'] as const)('POL-9 autonomy OFF skips a %s run before any credit is reserved or model built, finalizing it cancelled with the policy message', async (table) => {
      setupSelectChain([mockAgent], [mockDrive]);
      off();
      const admit = vi.fn(async () => ({ admitted: true as const, release: vi.fn() }));

      const result = await executeWorkflow(fire(table), { admit });

      expect(result).toMatchObject({ success: false, skipped: true });
      expect(result.error).toContain("doesn't let agents run on their own");
      expect(admit).not.toHaveBeenCalled();
      expect(vi.mocked(createAIProvider)).not.toHaveBeenCalled();
    });

    test('POL-9 a MANUAL run (a person pressed run) is never blocked by the autonomy policy', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      off();
      const result = await executeWorkflow(fire('manual'));
      expect(result.skipped).toBeUndefined();
      expect(vi.mocked(createAIProvider)).toHaveBeenCalled();
    });

    test('POL-9 autonomy ON, or a drive with no org, runs the automatic source as before; the policy is read every run', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      const result = await executeWorkflow(fire('cron'));
      expect(result.skipped).toBeUndefined();
      expect(getDrivePolicies).toHaveBeenCalledWith(createInputFixture().driveId);
    });
  });

  describe('a workflow whose owner left ([D-OW-36])', () => {
    const fire = (table: 'cron' | 'manual' | 'taskTriggers' | 'calendarTriggers' | 'webhookTriggers') => {
      const base = createInputFixture();
      return { ...base, source: { table, id: table === 'cron' || table === 'manual' ? null : 'trig-1', triggerAt: table === 'manual' ? null : new Date() } as WorkflowExecutionInput['source'] };
    };

    test.each(['cron', 'manual', 'taskTriggers', 'calendarTriggers', 'webhookTriggers'] as const)('SPEND-6 (partial) a flagged owner-left workflow is skipped on a %s run before the policy, the admission or any hold, recorded cancelled with owner_left', async (table) => {
      setupSelectChain([mockAgent], [mockDrive]);
      readWorkflowOwnership.mockResolvedValue({ createdBy: 'user_123', ownerLeftAt: new Date() });
      const admit = vi.fn(async () => ({ admitted: true as const, release: vi.fn() }));

      const result = await executeWorkflow(fire(table), { admit });

      expect(readWorkflowOwnership).toHaveBeenCalledWith('wf_1');
      expect(result).toMatchObject({ success: false, skipped: true });
      expect(result.error).toContain('owner_left');
      expect(admit).not.toHaveBeenCalled();
      expect(getDrivePolicies).not.toHaveBeenCalled();
      expect(vi.mocked(createAIProvider)).not.toHaveBeenCalled();
      expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled', error: expect.stringContaining('owner_left') }));
    });

    test('SPEND-6 (partial) a workflow whose creator deleted their account (no creator) is skipped the same way: nothing runs under a missing person', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      readWorkflowOwnership.mockResolvedValue({ createdBy: null, ownerLeftAt: null });
      const admit = vi.fn(async () => ({ admitted: true as const, release: vi.fn() }));
      const result = await executeWorkflow(fire('cron'), { admit });
      expect(result).toMatchObject({ success: false, skipped: true });
      expect(admit).not.toHaveBeenCalled();
    });

    test.each(['cron', 'manual', 'taskTriggers', 'webhookTriggers'] as const)('SPEND-6 (partial) a %s run composed as the old creator of a since-reassigned workflow is skipped owner_changed before any gate, never run as them (review #2831 P2-2)', async (table) => {
      setupSelectChain([mockAgent], [mockDrive]);
      readWorkflowOwnership.mockResolvedValue({ createdBy: 'user_new_owner', ownerLeftAt: null });
      const admit = vi.fn(async () => ({ admitted: true as const, release: vi.fn() }));

      const result = await executeWorkflow(fire(table), { admit });

      expect(result).toMatchObject({ success: false, skipped: true });
      expect(result.error).toContain('owner_changed');
      expect(admit).not.toHaveBeenCalled();
      expect(vi.mocked(createAIProvider)).not.toHaveBeenCalled();
    });

    test('a calendar run is not compared: it runs as its scheduler, whom its executor re-read before gating', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      readWorkflowOwnership.mockResolvedValue({ createdBy: 'user_other', ownerLeftAt: null });
      const result = await executeWorkflow(fire('calendarTriggers'));
      expect(result.skipped).toBeUndefined();
    });

    test('the claim is won BEFORE the ownership read, so an overlapping fire records nothing; a standing owner runs as before', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      readWorkflowOwnership.mockResolvedValue({ createdBy: 'user_123', ownerLeftAt: null });
      const admit = vi.fn(async () => ({ admitted: true as const, release: vi.fn() }));
      const result = await executeWorkflow(fire('cron'), { admit });
      expect(result.skipped).toBeUndefined();
      expect(admit).toHaveBeenCalledTimes(1);
      expect(mockInsertReturning.mock.invocationCallOrder[0]).toBeLessThan(readWorkflowOwnership.mock.invocationCallOrder[0]);
    });
  });

  test('usage tracking is awaited — the usage write is durable before executeWorkflow resolves', async () => {
    // trackAIUsage's contract is explicit: it must be awaited so the usage log
    // (and the billing settle it drives) is durable before the caller returns.
    // A fire-and-forget call here would let a hold be released (and, in the
    // billing-off ceiling path, a next run be admitted) before the cost lands.
    // Barrier-style proof: hold the tracking promise open, assert the workflow
    // CANNOT complete while it is pending, then release and assert completion —
    // a zero-delay timer could race and pass even against fire-and-forget.
    setupSelectChain([mockAgent], [mockDrive]);
    let resolveTracking!: () => void;
    let trackingCalled = false;
    const { AIMonitoring } = await import('@pagespace/lib/monitoring/ai-monitoring');
    vi.mocked(AIMonitoring.trackUsage).mockImplementation(() => {
      trackingCalled = true;
      return new Promise<void>((res) => {
        resolveTracking = res;
      }) as never;
    });

    const pending = executeWorkflow(createInputFixture());
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(trackingCalled).toBe(true));
    // Flush several macrotask turns: with a fire-and-forget call the workflow
    // would complete here despite tracking still being pending.
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);

    resolveTracking();
    const result = await pending;
    expect(result.success).toBe(true);
  });

  test('successful execution with tools', async () => {
    setupSelectChain([mockAgent], [mockDrive]);

    const result = await executeWorkflow(createInputFixture());

    expect(result.success).toBe(true);
    expect(result.responseText).toBe('Report complete');
    expect(result.toolCallCount).toBe(1);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(generateText).toHaveBeenCalledTimes(1);

    const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
    expect(genCall.tools).toBeDefined();
    const toolKeys = Object.keys(genCall.tools as object);
    expect(toolKeys).toContain('list_pages');
    expect(toolKeys).toContain('create_page');
    expect(toolKeys).not.toContain('search_pages');
  });

  describe('website logins in an unattended run (slices 4 / 4c)', () => {
    test('given no saved sign-in the person let scheduled runs reuse, should never offer browser_login (the password always needs them there)', async () => {
      mockSchedulableSavedSession.mockResolvedValueOnce(false);
      // Everything else would offer the browser: the sandbox is on, the payer eligible, the run's session up.
      mockResolveSandboxToolEligibility.mockResolvedValue(true);
      mockSpawnSession.mockResolvedValue({ ok: true, session: { id: 'wf-ses-nologin' } });
      setupSelectChain([{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages', 'browser_login'] }], [mockDrive]);
      await executeWorkflow(createInputFixture());
      const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
      expect({ browser: Object.keys(genCall.tools as object).includes('list_pages'), login: Object.keys(genCall.tools as object).includes('browser_login') }).toEqual({ browser: true, login: false });
    });

    test('given such a saved sign-in on this agent, should offer browser_login, asking for exactly this agent', async () => {
      mockSchedulableSavedSession.mockResolvedValueOnce(true);
      // The browser follows the agent's sandbox switch and payer tier, as in chat, and runs in the run's session.
      mockResolveSandboxToolEligibility.mockResolvedValue(true);
      mockSpawnSession.mockResolvedValue({ ok: true, session: { id: 'wf-ses-login' } });
      setupSelectChain([{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages', 'browser_login'] }], [mockDrive]);
      await executeWorkflow(createInputFixture());
      const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
      expect({ offered: Object.keys(genCall.tools as object).includes('browser_login'), agentPageId: (mockSchedulableSavedSession.mock.calls.at(-1) as unknown as [{ agentPageId: string }])[0].agentPageId }).toEqual({ offered: true, agentPageId: mockAgent.id });
    });
  });

  describe('sandbox tool gating (agent.sandboxEnabled + payer tier)', () => {
    test('an agent with sandboxEnabled off never gets sandbox tools, even if enabledTools lists them', async () => {
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: false, enabledTools: ['list_pages', 'bash'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(true);
      const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
      const toolKeys = Object.keys(genCall.tools as object);
      expect(toolKeys).toContain('list_pages');
      expect(toolKeys).not.toContain('bash');
      // Short-circuited before ever resolving payer tier — sandboxEnabled off
      // is decisive on its own.
      expect(mockResolveSandboxToolEligibility).not.toHaveBeenCalled();
    });

    test('an agent with sandboxEnabled on but an ineligible (free-tier) payer does not get sandbox tools', async () => {
      mockResolveSandboxToolEligibility.mockResolvedValue(false);
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages', 'bash'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(true);
      expect(mockResolveSandboxToolEligibility).toHaveBeenCalledWith('drive_abc', expect.objectContaining({ via: 'automation', userId: 'user_123' }));
      const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
      const toolKeys = Object.keys(genCall.tools as object);
      expect(toolKeys).toContain('list_pages');
      expect(toolKeys).not.toContain('bash');
    });

    test('a MANUAL run strips the dispatch pair too — a fire-and-forget worker would outlive the run-scoped session the finally ends (codex round 11)', async () => {
      mockResolveSandboxToolEligibility.mockResolvedValue(false);
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages', 'bash', 'spawn_session'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(
        createInputFixture({ source: { table: 'manual', id: null, triggerAt: null } }),
      );

      expect(result.success).toBe(true);
      const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
      const toolKeys = Object.keys(genCall.tools as object);
      expect(toolKeys).toContain('list_pages');
      expect(toolKeys).not.toContain('bash');
      expect(toolKeys).not.toContain('spawn_session');
      // Nothing survived that could act in a fresh run-scoped workspace.
      expect(mockSpawnSession).not.toHaveBeenCalled();
      expect(mockCreateConversationInSession).not.toHaveBeenCalled();
    });

    test('a NON-interactive fire (cron/webhook/task/calendar) strips the dispatch pair and mints no session for the leftovers (codex round 7)', async () => {
      mockResolveSandboxToolEligibility.mockResolvedValue(false);
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages', 'spawn_session'] }],
        [mockDrive],
      );

      // Fixture default source is cron — no live user request, so
      // spawn_session's chat-pipeline dispatch could never authenticate.
      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(true);
      const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
      const toolKeys = Object.keys(genCall.tools as object);
      expect(toolKeys).toContain('list_pages');
      expect(toolKeys).not.toContain('spawn_session');
      // Nothing left that could act in a fresh run-scoped workspace — no
      // session row is spent on it.
      expect(mockSpawnSession).not.toHaveBeenCalled();
      expect(mockCreateConversationInSession).not.toHaveBeenCalled();
    });

    test('a NON-interactive compute-eligible run still gets its run-scoped session — bash needs no dispatch', async () => {
      mockResolveSandboxToolEligibility.mockResolvedValue(true);
      mockSpawnSession.mockResolvedValue({ ok: true, session: { id: 'wf-ses-cron' } });
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages', 'bash', 'spawn_session'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(true);
      const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
      const toolKeys = Object.keys(genCall.tools as object);
      expect(toolKeys).toContain('bash');
      expect(toolKeys).not.toContain('spawn_session');
      expect(mockSpawnSession).toHaveBeenCalledTimes(1);
      expect(mockEndSession).toHaveBeenCalledWith('wf-ses-cron');
    });

    test('an agent with sandboxEnabled on and an eligible (Pro+) payer gets sandbox tools, backed by a run-scoped session', async () => {
      mockResolveSandboxToolEligibility.mockResolvedValue(true);
      mockSpawnSession.mockResolvedValue({ ok: true, session: { id: 'wf-ses-1' } });
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages', 'bash'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(true);
      const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
      const toolKeys = Object.keys(genCall.tools as object);
      expect(toolKeys).toContain('list_pages');
      expect(toolKeys).toContain('bash');
      // The sandbox runner refuses session-less page conversations, so a
      // sandbox-capable run must execute against a REAL bound conversation —
      // and release the session's compute when the run ends (review #2326).
      expect(mockSpawnSession).toHaveBeenCalledTimes(1);
      expect(mockCreateConversationInSession).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: 'wf-ses-1', agentPageId: mockAgent.id }),
      );
      expect(mockEndSession).toHaveBeenCalledWith('wf-ses-1');
    });

    test('a spawn refusal (owner at session cap) degrades to running WITHOUT sandbox tools instead of failing the run', async () => {
      mockResolveSandboxToolEligibility.mockResolvedValue(true);
      mockSpawnSession.mockResolvedValue({ ok: false, reason: 'session_limit_reached' });
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages', 'bash'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(true);
      const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
      const toolKeys = Object.keys(genCall.tools as object);
      expect(toolKeys).toContain('list_pages');
      expect(toolKeys).not.toContain('bash');
      expect(mockCreateConversationInSession).not.toHaveBeenCalled();
      expect(mockEndSession).not.toHaveBeenCalled();
    });

    test('a RESOLVED teardown failure ({ok:false}) is retried and error-logged like a throw — not mistaken for success (codex round 10)', async () => {
      mockResolveSandboxToolEligibility.mockResolvedValue(true);
      mockSpawnSession.mockResolvedValue({ ok: true, session: { id: 'wf-ses-resolvedfail' } });
      mockEndSession.mockResolvedValue({ ok: false, reason: 'teardown_failed', detail: 'sprite kill timed out' });
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages', 'bash'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(true);
      // Both bounded attempts consumed — an {ok:false} resolution is a real
      // failure (the Sprite stays live and billing), never a success.
      expect(mockEndSession).toHaveBeenCalledTimes(2);
    });

    test('the tool context carries the workflow agent identity via chatSource — channel messages and session reads attribute to the agent (codex round 10)', async () => {
      mockResolveSandboxToolEligibility.mockResolvedValue(false);
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(
        createInputFixture({ source: { table: 'manual', id: null, triggerAt: null } }),
      );

      expect(result.success).toBe(true);
      const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
      const ctx = genCall.experimental_context as { chatSource?: { type: string; agentPageId?: string } };
      expect(ctx.chatSource).toEqual({ type: 'page', agentPageId: 'agent_1', agentTitle: 'Report Agent' });
    });

    test('a transient endSession fault is retried once; the run still succeeds (durable backstop is the orphan reconcile cron)', async () => {
      mockResolveSandboxToolEligibility.mockResolvedValue(true);
      mockSpawnSession.mockResolvedValue({ ok: true, session: { id: 'wf-ses-retry' } });
      mockEndSession
        .mockRejectedValueOnce(new Error('transient teardown blip'))
        .mockResolvedValueOnce({ ok: true });
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages', 'bash'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(true);
      expect(mockEndSession).toHaveBeenCalledTimes(2);
      expect(mockEndSession).toHaveBeenNthCalledWith(2, 'wf-ses-retry');
    });

    test('a teardown that fails BOTH attempts still returns the workflow result — the reaper owns the residual', async () => {
      mockResolveSandboxToolEligibility.mockResolvedValue(true);
      mockSpawnSession.mockResolvedValue({ ok: true, session: { id: 'wf-ses-stuck' } });
      mockEndSession.mockRejectedValue(new Error('teardown keeps failing'));
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages', 'bash'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(true);
      expect(mockEndSession).toHaveBeenCalledTimes(2);
    });

    test('a conversation-bind failure ends the just-minted session and degrades to no sandbox tools', async () => {
      mockResolveSandboxToolEligibility.mockResolvedValue(true);
      mockSpawnSession.mockResolvedValue({ ok: true, session: { id: 'wf-ses-2' } });
      mockCreateConversationInSession.mockRejectedValue(new Error('bind blew up\nparams: bound-secret'));
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages', 'bash'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(true);
      const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
      expect(Object.keys(genCall.tools as object)).not.toContain('bash');
      // The scratch session must not be left live and billing.
      expect(mockEndSession).toHaveBeenCalledWith('wf-ses-2');
      const warned = JSON.stringify(vi.mocked(loggers.api.warn).mock.calls);
      expect(warned).toContain('bind blew up');
      expect(warned).not.toContain('bound-secret');
    });
  });

  describe('a run persists its tool calls, not just its text', () => {
    test('given a run that called tools, the saved assistant message carries the tool parts and columns', async () => {
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: false, enabledTools: ['list_pages'] }],
        [mockDrive],
      );
      vi.mocked(generateText).mockResolvedValue({
        text: 'Done.',
        steps: [
          {
            text: '',
            toolCalls: [{ toolCallId: 'c1', toolName: 'list_pages', input: { driveId: 'd1' } }],
            content: [
              { type: 'tool-call', toolCallId: 'c1', toolName: 'list_pages', input: { driveId: 'd1' } },
              { type: 'tool-result', toolCallId: 'c1', toolName: 'list_pages', input: { driveId: 'd1' }, output: { pages: [] } },
            ],
          },
          { text: 'Done.', toolCalls: [], content: [{ type: 'text', text: 'Done.' }] },
        ],
        usage: { inputTokens: 1, outputTokens: 1 },
        totalUsage: { inputTokens: 1, outputTokens: 1 },
      } as never);

      await executeWorkflow(createInputFixture());

      const assistantSave = vi.mocked(messageRepository.savePageMessage).mock.calls
        .map(([args]) => args)
        .find((args) => args.role === 'assistant');
      expect(assistantSave?.content).toBe('Done.');
      expect(assistantSave?.uiMessage?.parts.map((p) => p.type)).toEqual(['tool-list_pages', 'text']);
      expect(assistantSave?.toolCalls?.map((c) => c.toolName)).toEqual(['list_pages']);
      expect(assistantSave?.toolResults?.map((r) => r.state)).toEqual(['output-available']);
    });
  });

  describe('every run persists into a REAL conversation (#2686)', () => {
    // Distinct ids per createId call, so the assertions can tell the
    // conversation id apart from the message ids.
    beforeEach(() => {
      let n = 0;
      vi.mocked(createId).mockImplementation(() => `cuid${++n}`);
    });

    function savedConversationIds(): unknown[] {
      return vi.mocked(messageRepository.savePageMessage).mock.calls.map(
        ([args]) => (args as { conversationId: string }).conversationId,
      );
    }

    test('sandbox OFF: mints a page conversation for the agent and saves both messages into it', async () => {
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: false, enabledTools: ['list_pages'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(true);
      expect(mockCreateConversation).toHaveBeenCalledTimes(1);
      const [conversationId, userId, pageId, opts] = mockCreateConversation.mock.calls[0];
      expect(userId).toBe('user_123');
      expect(pageId).toBe('agent_1');
      expect(opts).toEqual({ title: 'Workflow: Test Workflow' });
      expect(conversationId).not.toMatch(/^workflow-/);
      expect(savedConversationIds()).toEqual([conversationId, conversationId]);
      expect(result.conversationId).toBe(conversationId);
      const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
      expect((genCall.experimental_context as { conversationId: string }).conversationId).toBe(conversationId);
      // The row exists BEFORE the model (and therefore any tool) runs.
      expect(mockCreateConversation.mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(generateText).mock.invocationCallOrder[0]);
    });

    test('sandbox ON but spawn refused: still mints a plain conversation', async () => {
      mockSpawnSession.mockResolvedValue({ ok: false, reason: 'session_limit_reached' });
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages', 'bash'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(true);
      expect(mockCreateConversation).toHaveBeenCalledTimes(1);
      const conversationId = mockCreateConversation.mock.calls[0][0];
      expect(savedConversationIds()).toEqual([conversationId, conversationId]);
    });

    test('sandbox ON with a bound session: messages land in the BOUND conversation, no second row is minted', async () => {
      mockSpawnSession.mockResolvedValue({ ok: true, session: { id: 'wf-ses-bound' } });
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: true, enabledTools: ['list_pages', 'bash'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(true);
      expect(mockCreateConversation).not.toHaveBeenCalled();
      const bound = (mockCreateConversationInSession.mock.calls[0][0] as { conversationId: string }).conversationId;
      expect(savedConversationIds()).toEqual([bound, bound]);
      expect(result.conversationId).toBe(bound);
    });

    test('generation throws: the user prompt is already saved, so the conversation is not left empty', async () => {
      vi.mocked(generateText).mockRejectedValue(new Error('provider 503'));
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: false, enabledTools: ['list_pages'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(false);
      const conversationId = mockCreateConversation.mock.calls[0][0];
      const saves = vi.mocked(messageRepository.savePageMessage).mock.calls;
      expect(saves).toHaveLength(1);
      expect(saves[0][0]).toMatchObject({ conversationId, role: 'user', content: 'Generate a report' });
      expect(vi.mocked(messageRepository.savePageMessage).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(generateText).mock.invocationCallOrder[0]);
    });

    test('a conversation that could not be created fails the run BEFORE the model runs', async () => {
      mockCreateConversation.mockResolvedValue('message_owner_conflict');
      setupSelectChain(
        [{ ...mockAgent, sandboxEnabled: false, enabledTools: ['list_pages'] }],
        [mockDrive],
      );

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(false);
      expect(result.error).toContain('message_owner_conflict');
      expect(generateText).not.toHaveBeenCalled();
      expect(messageRepository.savePageMessage).not.toHaveBeenCalled();
    });
  });

  test('merges granted integration tools for workflow agents', async () => {
    setupSelectChain(
      [{ ...mockAgent, enabledTools: [] }],
      [mockDrive],
    );
    mockResolvePageAgentIntegrationTools.mockResolvedValue({
      github_create_issue: { name: 'github_create_issue' },
    });

    const result = await executeWorkflow(createInputFixture());

    expect(result.success).toBe(true);
    expect(mockResolvePageAgentIntegrationTools).toHaveBeenCalledWith({
      agentId: 'agent_1',
      actor: automationActor('user_123', 'workflow:cron', inDrives('drive_abc')),
      driveId: 'drive_abc',
      currentTools: {},
      contextDriveId: 'drive_abc',
    });

    const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
    const toolKeys = Object.keys(genCall.tools as object);
    expect(toolKeys).toContain('github_create_issue');
  });

  test('execution without tools when enabledTools is empty', async () => {
    setupSelectChain(
      [{ ...mockAgent, enabledTools: [] }],
      [mockDrive],
    );

    const result = await executeWorkflow(createInputFixture());

    expect(result.success).toBe(true);
    const genCall = vi.mocked(generateText).mock.calls[0][0] as Record<string, unknown>;
    expect(genCall.tools).toBeUndefined();
  });

  test('appends context page content to prompt', async () => {
    setupSelectChain(
      [mockAgent],
      [mockDrive],
      [{ id: 'ctx_1', title: 'Meeting Notes', content: 'Discussed Q4 goals' }],
    );

    const input = createInputFixture({ contextPageIds: ['ctx_1'] });
    const result = await executeWorkflow(input);

    expect(result.success).toBe(true);
    const saveCall = vi.mocked(messageRepository.savePageMessage).mock.calls[0][0];
    expect(saveCall.content).toContain('Meeting Notes');
    expect(saveCall.content).toContain('Discussed Q4 goals');
  });

  test('context page query includes driveId filter', async () => {
    const { eq, and, inArray } = await import('@pagespace/db/operators');
    setupSelectChain(
      [mockAgent],
      [mockDrive],
      [{ id: 'ctx_1', title: 'Same Drive Page', content: 'Safe content' }],
    );

    const input = createInputFixture({ contextPageIds: ['ctx_1'] });
    await executeWorkflow(input);

    expect(and).toHaveBeenCalled();
    expect(eq).toHaveBeenCalledWith('driveId', 'drive_abc');
    expect(inArray).toHaveBeenCalledWith('id', ['ctx_1']);
  });

  test('eventContext.promptOverride replaces the workflow prompt for this run', async () => {
    setupSelectChain([mockAgent], [mockDrive]);

    const input = createInputFixture({
      prompt: 'Stored workflow prompt',
      eventContext: { promptOverride: '<scheduled-event>...event prompt...</scheduled-event>' },
    });
    const result = await executeWorkflow(input);

    expect(result.success).toBe(true);
    const saveCall = vi.mocked(messageRepository.savePageMessage).mock.calls[0][0];
    expect(saveCall.content).toContain('event prompt');
    expect(saveCall.content).not.toContain('Stored workflow prompt');
  });

  test('a run started by a calendar event names that event to its tools', async () => {
    setupSelectChain([mockAgent], [mockDrive]);
    await executeWorkflow(createInputFixture({ eventContext: { calendarEventId: 'event_1' } }));
    expect(vi.mocked(generateText).mock.calls[0][0]).toMatchObject({ experimental_context: { triggeredByEventId: 'event_1' } });
  });

  test('saves user and assistant messages to database', async () => {
    setupSelectChain([mockAgent], [mockDrive]);

    await executeWorkflow(createInputFixture());

    expect(messageRepository.savePageMessage).toHaveBeenCalledTimes(2);
    const [userSave, assistantSave] = vi.mocked(messageRepository.savePageMessage).mock.calls;
    expect(userSave[0].role).toBe('user');
    expect(assistantSave[0].role).toBe('assistant');
    expect(assistantSave[0].content).toBe('Report complete');
  });

  test('thrown exception returns error with duration', async () => {
    setupSelectChain([mockAgent], [mockDrive]);
    vi.mocked(generateText).mockRejectedValue(new Error('Network timeout'));

    const result = await executeWorkflow(createInputFixture());

    expect(result.success).toBe(false);
    expect(result.error).toBe('Network timeout');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  // ==========================================================================
  // workflow_runs lifecycle (TDD: Riteway-style assertions on the new claim
  // and finalize behavior — every fire writes one row at start, one update
  // at end, and a partial unique index loses its claim with claimConflict.)
  // ==========================================================================

  test('inserts a workflow_runs row at execute-start with the source coordinates', async () => {
    setupSelectChain([mockAgent], [mockDrive]);

    const triggerAt = new Date('2026-04-15T09:00:00Z');
    await executeWorkflow(createInputFixture({
      source: { table: 'calendarTriggers', id: 'trg-42', triggerAt },
    }));

    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({
      workflowId: 'wf_1',
      sourceTable: 'calendarTriggers',
      sourceId: 'trg-42',
      triggerAt,
      status: 'running',
    }));
    expect(mockOnConflictDoNothing).toHaveBeenCalled();
  });

  test('updates the workflow_runs row with success status, endedAt, and conversationId on finish', async () => {
    setupSelectChain([mockAgent], [mockDrive]);

    const result = await executeWorkflow(createInputFixture());

    expect(result.success).toBe(true);
    expect(result.runId).toBe('run_1');
    // The finalize update writes status, endedAt, durationMs, error, conversationId
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({
      status: 'success',
      endedAt: expect.any(Date),
      durationMs: expect.any(Number),
      error: null,
    }));
  });

  test('finalizes workflow_runs with status=error when execution fails', async () => {
    setupSelectChain([mockAgent], [mockDrive]);
    vi.mocked(generateText).mockRejectedValue(new Error('Agent crashed'));

    await executeWorkflow(createInputFixture());

    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({
      status: 'error',
      error: 'Agent crashed',
    }));
  });

  test('returns claimConflict and skips execution when the partial unique index rejects the insert', async () => {
    // ON CONFLICT DO NOTHING returning [] means the (workflowId) WHERE
    // status='running' partial unique index already has a row for this workflow.
    mockInsertReturning.mockResolvedValueOnce([]);

    const result = await executeWorkflow(createInputFixture());

    expect(result.claimConflict).toBe(true);
    expect(result.success).toBe(false);
    expect(generateText).not.toHaveBeenCalled();
    // No finalize update happens because no run was claimed.
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  test('logs a failed run by its id, never with its error, which can hold page titles or query values', async () => {
    setupSelectChain([{ ...mockAgent, isTrashed: true }], [mockDrive]);

    const result = await executeWorkflow(createInputFixture());

    expect(result.success).toBe(false);
    const calls = vi.mocked(loggers.api.error).mock.calls.filter(([message]) => message === 'Workflow run failed');
    expect(calls).toHaveLength(1);
    expect(Object.keys(calls[0][1] as object)).toEqual(['runId']);
  });

  test('logs a run that threw without the message, which can hold a query and its values', async () => {
    setupSelectChain([mockAgent], [mockDrive]);
    vi.mocked(generateText).mockRejectedValueOnce(new Error('Failed query: select 1 params: Salaries 2027'));

    const result = await executeWorkflow(createInputFixture());

    expect(result.error).toContain('Salaries 2027');
    const calls = vi.mocked(loggers.api.error).mock.calls;
    expect(calls.map(([message]) => message)).toContain('Workflow execution failed');
    expect(JSON.stringify(calls)).not.toContain('Salaries 2027');
  });

  test('keeps the values of a failed query out of what the run and its credit check store and return', async () => {
    const failedQuery = () => new Error('Failed query: select 1\nparams: bound-secret');
    setupSelectChain([mockAgent], [mockDrive]);
    vi.mocked(generateText).mockRejectedValueOnce(failedQuery());
    const run = await executeWorkflow(createInputFixture());
    setupSelectChain([mockAgent], [mockDrive]);
    const gate = await executeWorkflow(createInputFixture(), { admit: vi.fn().mockRejectedValue(failedQuery()) });

    expect(run.error).toContain('Failed query: select 1');
    expect(gate.error).toContain('Failed query: select 1');
    expect(JSON.stringify([run, gate, mockUpdateSet.mock.calls])).not.toContain('bound-secret');
  });

  test("stores why the creator's own key was refused, also when the call was retried", async () => {
    const refusal = byokErrorResponse('limits_exceeded');
    const call = Object.assign(new Error('Too many requests'), { statusCode: refusal.status, responseBody: await refusal.text() });
    for (const thrown of [call, Object.assign(new Error('Failed after 3 attempts.'), { errors: [call], lastError: call })]) {
      setupSelectChain([mockAgent], [mockDrive]);
      vi.mocked(generateText).mockRejectedValueOnce(thrown);
      expect((await executeWorkflow(createInputFixture())).error).toBe(`AI provider error: ${BYOK_REFUSALS.limits_exceeded.message}`);
    }
  });

  test('keeps the last cause of a retried call, not a refusal that came before it', async () => {
    const refusal = Object.assign(new Error('Unavailable'), { responseBody: await byokErrorResponse('plane_unavailable').text() });
    const last = Object.assign(new Error('Insufficient credits'), { responseBody: '{"error":{"message":"Insufficient credits"}}' });
    setupSelectChain([mockAgent], [mockDrive]);
    vi.mocked(generateText).mockRejectedValueOnce(Object.assign(new Error('Failed after 2 attempts. Last error: Insufficient credits'), { errors: [refusal, last], lastError: last }));

    expect((await executeWorkflow(createInputFixture())).error).toBe('Failed after 2 attempts. Last error: Insufficient credits');
  });

  test("never logs or returns the message of a failed end-of-run save, which repeats the run's error", async () => {
    setupSelectChain([mockAgent], [mockDrive]);
    mockUpdateWhere.mockRejectedValueOnce(new Error('Failed query: update params: Salaries 2027'));

    const result = await executeWorkflow(createInputFixture());

    expect(result.finalizeError).toBeTruthy();
    expect(JSON.stringify([result.finalizeError, vi.mocked(loggers.api.error).mock.calls])).not.toContain('Salaries 2027');
  });

  test('surfaces a finalizeError on the result when the end-of-run UPDATE fails', async () => {
    setupSelectChain([mockAgent], [mockDrive]);
    // Simulate a transient DB failure on the finalize UPDATE.
    mockUpdateWhere.mockRejectedValueOnce(new Error('connection terminated'));

    const result = await executeWorkflow(createInputFixture());

    // Execution itself completed successfully — the run text is there —
    // but persisted state diverges (row stuck in 'running'), so callers
    // see finalizeError.
    expect(result.success).toBe(true);
    expect(result.finalizeError).toBe('Error');
  });

  // ==========================================================================
  // Admission hook: the caller's credit gate runs INSIDE the claim, so only the
  // fire that holds the running claim can be refused and record the refusal —
  // an overlapping fire loses the claim first and never reaches the gate.
  // ==========================================================================

  describe('admit hook', () => {
    test('runs after the running claim and before any model is built', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      const admit = vi.fn().mockResolvedValue({ admitted: true, release: vi.fn() });

      await executeWorkflow(createInputFixture(), { admit });

      expect(admit).toHaveBeenCalledTimes(1);
      expect(mockInsertReturning.mock.invocationCallOrder[0]).toBeLessThan(admit.mock.invocationCallOrder[0]);
      expect(admit.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(createAIProvider).mock.invocationCallOrder[0]);
    });

    test('is never consulted when the claim is lost to an in-flight run', async () => {
      mockInsertReturning.mockResolvedValueOnce([]);
      const admit = vi.fn();

      const result = await executeWorkflow(createInputFixture(), { admit });

      expect(result.claimConflict).toBe(true);
      expect(admit).not.toHaveBeenCalled();
    });

    test('a refusal runs no model and finalizes the claimed run as cancelled with the reason', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      const admit = vi.fn().mockResolvedValue({ admitted: false, error: 'AI credit gate denied: out_of_credits' });

      const result = await executeWorkflow(createInputFixture(), { admit });

      expect(result).toEqual(expect.objectContaining({
        success: false,
        skipped: true,
        error: 'AI credit gate denied: out_of_credits',
        runId: 'run_1',
      }));
      expect(createAIProvider).not.toHaveBeenCalled();
      expect(generateText).not.toHaveBeenCalled();
      expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({
        status: 'cancelled',
        error: 'AI credit gate denied: out_of_credits',
      }));
    });

    test('an admitted run releases exactly once, after the model call settles', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      const release = vi.fn();

      const result = await executeWorkflow(createInputFixture(), {
        admit: vi.fn().mockResolvedValue({ admitted: true, release }),
      });

      expect(result.success).toBe(true);
      expect(release).toHaveBeenCalledTimes(1);
      expect(vi.mocked(generateText).mock.invocationCallOrder[0]).toBeLessThan(release.mock.invocationCallOrder[0]);
    });

    test('SPEND-6 (partial) an admitted run does not report completion until its hold is released', async () => {
      // A fire-and-forget release let executeWorkflow return while the hold row still
      // existed: the cron/trigger callers reported done with a hold still counting
      // against the wallet (and SPEND-6's integration check saw a live hold).
      setupSelectChain([mockAgent], [mockDrive]);
      let deleteHold: () => void = () => undefined;
      const release = vi.fn(() => new Promise<void>((resolve) => { deleteHold = resolve; }));
      let done = false;

      const run = executeWorkflow(createInputFixture(), {
        admit: vi.fn().mockResolvedValue({ admitted: true, release }),
      }).then((result) => { done = true; return result; });
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(done).toBe(false);

      deleteHold();
      expect((await run).success).toBe(true);
    });

    test('an admitted run releases when the run fails', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      vi.mocked(generateText).mockRejectedValue(new Error('Agent crashed'));
      const release = vi.fn();

      await executeWorkflow(createInputFixture(), { admit: vi.fn().mockResolvedValue({ admitted: true, release }) });

      expect(release).toHaveBeenCalledTimes(1);
    });

    test('a run on PageSpace\'s key that fails after some rounds records no usage of its own, so nothing new is charged', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      vi.mocked(generateText).mockImplementation((async ({ onStepFinish }: { onStepFinish: (step: unknown) => void }) => {
        onStepFinish({ usage: { inputTokens: 900, outputTokens: 600 } });
        throw new Error('Agent crashed');
      }) as never);

      expect((await executeWorkflow(createInputFixture())).success).toBe(false);
      expect(AIMonitoring.trackUsage).not.toHaveBeenCalled();
    });

    test('SPEND-6 (partial) an admitted run settles its usage on the wallet the gate reserved on, and its tools spend the same drive wallet', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      const creditSpend = { spend: { kind: 'automation' as const, driveId: 'drive_1' }, walletId: 'w_product' };

      await executeWorkflow(createInputFixture(), {
        admit: vi.fn().mockResolvedValue({ admitted: true, release: vi.fn(), creditSpend }),
      });

      expect(AIMonitoring.trackUsage).toHaveBeenCalledWith(expect.objectContaining({ walletId: 'w_product', source: 'workflow' }));
      const genCall = vi.mocked(generateText).mock.calls[0][0] as { experimental_context: { creditSpend?: unknown } };
      expect(genCall.experimental_context.creditSpend).toEqual({ ...creditSpend, automationRef: 'workflow:wf_1' });
    });

    test('HIST-03 a tool-loop step settles its AGGREGATE usage — totalUsage, never just the last round', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      // A tool loop's last round used 150/100 tokens, but every round together used
      // 1,500/1,000. Accounting on `usage` would under-count by an order of magnitude
      // (#2736): caps and the daily ceiling would admit spend the run actually made.
      vi.mocked(generateText).mockResolvedValue({
        text: 'done',
        steps: [
          { text: 'round 1', toolCalls: [{}], usage: { inputTokens: 900, outputTokens: 600 } },
          { text: 'round 2', toolCalls: [], usage: { inputTokens: 150, outputTokens: 100 } },
        ],
        usage: { inputTokens: 150, outputTokens: 100 },
        totalUsage: { inputTokens: 1050, outputTokens: 700 },
      } as never);

      const result = await executeWorkflow(createInputFixture());

      expect(result.success).toBe(true);
      expect(AIMonitoring.trackUsage).toHaveBeenCalledWith(expect.objectContaining({
        inputTokens: 1050,
        outputTokens: 700,
        totalTokens: 1750,
      }));
      expect(result.usage).toEqual({ inputTokens: 1050, outputTokens: 700 });
    });

    test('SPEND-10 (partial) a run no person is present for records its workflow on its usage and hands it to its tools; a manual Run records none', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      const scheduled = { spend: { kind: 'automation' as const, driveId: 'drive_1' }, walletId: 'w_product', userId: 'user_creator' };
      await executeWorkflow(createInputFixture({ createdBy: 'user_creator' }), { admit: vi.fn().mockResolvedValue({ admitted: true, release: vi.fn(), creditSpend: scheduled }) });
      expect(AIMonitoring.trackUsage).toHaveBeenLastCalledWith(expect.objectContaining({ userId: 'user_creator', automationRef: 'workflow:wf_1' }));
      const genCall = vi.mocked(generateText).mock.calls[0][0] as { experimental_context: { creditSpend?: { automationRef?: string } } };
      expect(genCall.experimental_context.creditSpend?.automationRef).toBe('workflow:wf_1');

      setupSelectChain([mockAgent], [mockDrive]);
      const pressed = { spend: { kind: 'automation' as const, driveId: 'drive_1', personPresent: true as const }, walletId: 'w_product', userId: 'user_presser' };
      await executeWorkflow(createInputFixture({ createdBy: 'user_creator' }), { admit: vi.fn().mockResolvedValue({ admitted: true, release: vi.fn(), creditSpend: pressed }) });
      expect(AIMonitoring.trackUsage).toHaveBeenLastCalledWith(expect.objectContaining({ userId: 'user_presser', automationRef: undefined }));
    });

    test('SPEND-6 (partial) WAL-7 (partial) a MANUAL Run records its usage under the person who pressed Run (the consumer its gate bound), not the workflow\'s creator (review #2817 P2-3)', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      const creditSpend = { spend: { kind: 'automation' as const, driveId: 'drive_1', personPresent: true as const }, walletId: 'w_product', userId: 'user_presser' };

      await executeWorkflow(createInputFixture({ createdBy: 'user_creator' }), {
        admit: vi.fn().mockResolvedValue({ admitted: true, release: vi.fn(), creditSpend }),
      });

      expect(AIMonitoring.trackUsage).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user_presser', walletId: 'w_product', source: 'workflow' }));
      // Content access and the run's own records stay with the creator; only the spend is the presser's.
      const genCall = vi.mocked(generateText).mock.calls[0][0] as { experimental_context: { userId: string; creditSpend?: unknown } };
      expect(genCall.experimental_context.userId).toBe('user_creator');
      expect(genCall.experimental_context.creditSpend).toEqual(creditSpend);
    });

    test('SPEND-6 (partial) a scheduled run (no presser) still records its usage under the creator', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      const creditSpend = { spend: { kind: 'automation' as const, driveId: 'drive_1' }, walletId: 'w_product', userId: 'user_creator' };

      await executeWorkflow(createInputFixture({ createdBy: 'user_creator' }), { admit: vi.fn().mockResolvedValue({ admitted: true, release: vi.fn(), creditSpend }) });

      expect(AIMonitoring.trackUsage).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user_creator' }));
    });

    test('SPEND-6 (partial) a run gated before the claim settles on the wallet its caller names', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      const creditSpend = { spend: { kind: 'automation' as const, driveId: 'drive_1' }, walletId: 'w_product' };

      await executeWorkflow(createInputFixture(), { creditSpend });

      expect(AIMonitoring.trackUsage).toHaveBeenCalledWith(expect.objectContaining({ walletId: 'w_product' }));
    });

    test('SPEND-6 (partial) with wallets on, an automation run with no reserved wallet is refused before any model runs, so nothing can settle on a person', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      walletFlags.billingEnabled = true;

      // No admit and no creditSpend: the executor's own default names the drive and no wallet.
      const result = await executeWorkflow(createInputFixture());

      expect(result).toEqual(expect.objectContaining({ success: false, skipped: true }));
      expect(result.error).toMatch(/no drive wallet reserved/);
      expect(createAIProvider).not.toHaveBeenCalled();
      expect(generateText).not.toHaveBeenCalled();
      expect(AIMonitoring.trackUsage).not.toHaveBeenCalled();
    });

    test('SPEND-6 (partial) with wallets on, an admitted automation that names a drive wallet runs and settles there', async () => {
      setupSelectChain([mockAgent], [mockDrive]);
      walletFlags.billingEnabled = true;
      const creditSpend = { spend: { kind: 'automation' as const, driveId: 'drive_1' }, walletId: 'w_product' };

      const result = await executeWorkflow(createInputFixture(), { admit: vi.fn().mockResolvedValue({ admitted: true, release: vi.fn(), creditSpend }) });

      expect(result.success).toBe(true);
      expect(AIMonitoring.trackUsage).toHaveBeenCalledWith(expect.objectContaining({ walletId: 'w_product' }));
    });

    test('a throwing gate fails the run (finalized, not left running) and runs no model', async () => {
      setupSelectChain([mockAgent], [mockDrive]);

      const result = await executeWorkflow(createInputFixture(), {
        admit: vi.fn().mockRejectedValue(new Error('gate db down')),
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('gate db down');
      expect(createAIProvider).not.toHaveBeenCalled();
      expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', error: 'gate db down' }));
    });
  });
});

describe('executeWorkflow — explicit step chains', () => {
  /**
   * The insert mock must serve three shapes in step-chain runs:
   *   claim:        .values(...).onConflictDoNothing().returning()
   *   step row:     .values(...).returning()
   *   skipped batch: await .values(...)
   */
  function setupStepInserts() {
    let stepRowId = 0;
    mockInsert.mockReturnValue({ values: mockInsertValues });
    mockInsertValues.mockImplementation(() => ({
      onConflictDoNothing: mockOnConflictDoNothing,
      returning: vi.fn().mockResolvedValue([{ id: `step_${++stepRowId}` }]),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(undefined).then(resolve),
    }));
    mockOnConflictDoNothing.mockReturnValue({ returning: mockInsertReturning });
    mockInsertReturning.mockResolvedValue([{ id: 'run_1' }]);
  }

  beforeEach(() => {
    vi.resetAllMocks();
    modelEntitlement.mockResolvedValue({ allowed: true });
    // resetAllMocks wipes implementations — restore the session-mint defaults
    // (spawn refused ⇒ the executor degrades to running without sandbox tools).
    mockSpawnSession.mockResolvedValue({ ok: false, reason: 'spawn_failed' });
    mockCreateConversationInSession.mockResolvedValue(undefined);
    mockCreateConversation.mockResolvedValue('created');
    mockEndSession.mockResolvedValue({ ok: true });
    vi.mocked(isProviderError).mockReturnValue(false);
    vi.mocked(createAIProvider).mockResolvedValue(mockProviderResult as never);
    mockResolvePageAgentIntegrationTools.mockResolvedValue({});
    mockResolveSandboxToolEligibility.mockResolvedValue(true);
    vi.mocked(generateText).mockResolvedValue({
      text: 'AI step done',
      steps: [{ text: 'AI step done', toolCalls: [] }],
      usage: { inputTokens: 10, outputTokens: 5 },
      totalUsage: { inputTokens: 10, outputTokens: 5 },
    } as never);
    setupStepInserts();
    mockUpdate.mockReturnValue({ set: mockUpdateSet });
    mockUpdateSet.mockReturnValue({ where: mockUpdateWhere });
    mockUpdateWhere.mockResolvedValue(undefined);
    mockToolExecute.mockResolvedValue({ success: true });
  });

  const toolStep = {
    kind: 'tool' as const,
    toolName: 'insert_content',
    args: { pageId: 'page_1', anchor: '## Log', content: 'hello', position: 'after' as const },
  };

  test('deterministic-only chain: tool runs, no AI provider, no generateText, no chat messages', async () => {
    const result = await executeWorkflow(
      createInputFixture({ agentPageId: null, prompt: '', steps: [toolStep] })
    );

    expect(result.success).toBe(true);
    expect(result.toolCallCount).toBe(1);
    expect(result.conversationId).toBeUndefined();
    expect(generateText).not.toHaveBeenCalled();
    expect(createAIProvider).not.toHaveBeenCalled();
    expect(messageRepository.savePageMessage).not.toHaveBeenCalled();

    expect(mockToolExecute).toHaveBeenCalledTimes(1);
    const [args, options] = mockToolExecute.mock.calls[0];
    expect(args).toEqual(toolStep.args);
    expect(
      (options as { experimental_context: { userId: string } }).experimental_context.userId
    ).toBe('user_123');
  });

  test('$payload refs resolve from eventContext.payload before execution', async () => {
    const step = {
      ...toolStep,
      args: { ...toolStep.args, content: { $payload: 'issue.title' } },
    };
    const result = await executeWorkflow(
      createInputFixture({
        agentPageId: null,
        prompt: '',
        steps: [step],
        eventContext: { payload: { issue: { title: 'from-payload' } } },
      })
    );

    expect(result.success).toBe(true);
    expect(mockToolExecute.mock.calls[0][0]).toEqual({ ...toolStep.args, content: 'from-payload' });
  });

  test('$payload refs strict-fail without a payload (cron/manual) and the tool never runs', async () => {
    const step = { ...toolStep, args: { ...toolStep.args, content: { $payload: 'issue.title' } } };
    const result = await executeWorkflow(
      createInputFixture({ agentPageId: null, prompt: '', steps: [step] })
    );

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/no trigger payload/i);
    expect(mockToolExecute).not.toHaveBeenCalled();
  });

  test('fail-fast: failing step 1 skips step 2 and fails the run', async () => {
    mockToolExecute.mockResolvedValueOnce({ success: false, error: 'no edit permission' });

    const result = await executeWorkflow(
      createInputFixture({ agentPageId: null, prompt: '', steps: [toolStep, toolStep] })
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('step 1');
    expect(result.error).toContain('no edit permission');
    expect(mockToolExecute).toHaveBeenCalledTimes(1);

    // The skipped batch insert recorded step 2 as skipped.
    const skippedBatches = mockInsertValues.mock.calls
      .map(([v]) => v)
      .filter((v): v is Array<Record<string, unknown>> => Array.isArray(v));
    expect(skippedBatches).toHaveLength(1);
    expect(skippedBatches[0]).toEqual([
      expect.objectContaining({ position: 1, status: 'skipped', toolName: 'insert_content' }),
    ]);
  });

  test.each([
    ['a tool that throws a failed query', () => mockToolExecute.mockRejectedValueOnce(new Error('Failed query: select 1\nparams: bound-secret'))],
    ['a tool that answers with one', () => mockToolExecute.mockResolvedValueOnce({ success: false, error: 'Failed query: select 1\nparams: bound-secret' })],
    ['a step row that cannot be saved', () => mockInsertValues
      .mockImplementationOnce(() => ({ onConflictDoNothing: mockOnConflictDoNothing }))
      .mockImplementationOnce(() => { throw new Error('Failed query: select 1\nparams: bound-secret'); })],
  ])('given %s, stores and returns none of its values', async (_, arrange) => {
    arrange();

    const result = await executeWorkflow(createInputFixture({ agentPageId: null, prompt: '', steps: [toolStep] }));

    expect(result.error).toContain('Failed query: select 1');
    expect(JSON.stringify([result, mockUpdateSet.mock.calls, vi.mocked(loggers.api.error).mock.calls])).not.toContain('bound-secret');
  });

  test('mixed chain: tool step then ai step — one generateText, aggregated counts', async () => {
    setupSelectChain([mockAgent], [mockDrive]);

    const result = await executeWorkflow(
      createInputFixture({
        agentPageId: null,
        prompt: '',
        steps: [toolStep, { kind: 'ai' as const, prompt: 'summarize', agentPageId: 'agent_1' }],
      })
    );

    expect(result.success).toBe(true);
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(mockToolExecute).toHaveBeenCalledTimes(1);
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
  });

  test('ai step without any agent fails cleanly', async () => {
    const result = await executeWorkflow(
      createInputFixture({
        agentPageId: null,
        prompt: '',
        steps: [{ kind: 'ai' as const, prompt: 'p' }],
      })
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('no agentPageId');
    expect(generateText).not.toHaveBeenCalled();
  });

  test('tools outside the allowlist are rejected at run time', async () => {
    const result = await executeWorkflow(
      createInputFixture({
        agentPageId: null,
        prompt: '',
        steps: [{ kind: 'tool' as const, toolName: 'trash_drive', args: {} }],
      })
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('not deterministically invocable');
    expect(mockToolExecute).not.toHaveBeenCalled();
  });

  test('legacy runs (steps null) never write step rows', async () => {
    setupSelectChain([mockAgent], [mockDrive]);

    const result = await executeWorkflow(createInputFixture());

    expect(result.success).toBe(true);
    // Only the claim insert — values called exactly once.
    expect(mockInsertValues).toHaveBeenCalledTimes(1);
  });

  test('no steps and no agentPageId fails without claiming AI resources', async () => {
    const result = await executeWorkflow(
      createInputFixture({ agentPageId: null, prompt: '', steps: null })
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('no steps and no agentPageId');
    expect(generateText).not.toHaveBeenCalled();
  });
});

describe('executeWorkflow — credit refusal inside the run claim (retry semantics)', () => {
  type Refusal = 'too_many_in_flight' | 'daily_cap_exceeded' | 'out_of_credits' | 'requires_funding' | 'source_refused';
  const refuse = (reason: Refusal) =>
    vi.fn().mockResolvedValue({ admitted: false, error: `AI credit gate denied: ${reason}`, reason });

  beforeEach(() => {
    vi.resetAllMocks();
    walletFlags.billingEnabled = false;
    modelEntitlement.mockResolvedValue({ allowed: true });
    mockSpawnSession.mockResolvedValue({ ok: false, reason: 'spawn_failed' });
    mockCreateConversationInSession.mockResolvedValue(undefined);
    mockCreateConversation.mockResolvedValue('created');
    mockEndSession.mockResolvedValue({ ok: true });
    getDrivePolicies.mockResolvedValue(null);
    vi.mocked(isProviderError).mockReturnValue(false);
    vi.mocked(createAIProvider).mockResolvedValue(mockProviderResult as never);
    mockResolvePageAgentIntegrationTools.mockResolvedValue({});
    mockResolveSandboxToolEligibility.mockResolvedValue(true);
    vi.mocked(generateText).mockResolvedValue({
      text: 'Report complete',
      steps: [{ text: 'Report complete', toolCalls: [] }],
      usage: { inputTokens: 1, outputTokens: 1 },
      totalUsage: { inputTokens: 1, outputTokens: 1 },
    } as never);
    mockInsert.mockReturnValue({ values: mockInsertValues });
    mockInsertValues.mockReturnValue({ onConflictDoNothing: mockOnConflictDoNothing });
    mockOnConflictDoNothing.mockReturnValue({ returning: mockInsertReturning });
    mockInsertReturning.mockResolvedValue([{ id: 'run_1' }]);
    mockUpdate.mockReturnValue({ set: mockUpdateSet });
    mockUpdateSet.mockReturnValue({ where: mockUpdateWhere });
    mockUpdateWhere.mockResolvedValue(undefined);
    mockDelete.mockReturnValue({ where: mockDeleteWhere });
    mockDeleteWhere.mockResolvedValue(undefined);
  });

  const at = (table: 'cron' | 'calendarTriggers' | 'taskTriggers' | 'webhookTriggers', ageMs: number) =>
    createInputFixture({
      source: { table, id: table === 'cron' ? null : `${table}_1`, triggerAt: new Date(Date.now() - ageMs) } as WorkflowExecutionInput['source'],
    });
  const DAY = 24 * 60 * 60 * 1000;

  test('given a terminal refusal (an unclaimed agent), should finalize the claimed run as cancelled with the reason and never resolve a model', async () => {
    const result = await executeWorkflow(at('cron', 60_000), { admit: refuse('requires_funding') });

    expect(result).toMatchObject({
      success: false,
      skipped: true,
      error: 'AI credit gate denied: requires_funding',
      runId: 'run_1',
      refusal: { reason: 'requires_funding', kind: 'terminal' },
    });
    expect(result.retryable).toBeFalsy();
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled', error: 'AI credit gate denied: requires_funding' }));
    expect(mockDelete).not.toHaveBeenCalled();
    expect(createAIProvider).not.toHaveBeenCalled();
    expect(generateText).not.toHaveBeenCalled();
  });

  // The lost-run bug Phase 1b fixed: the calendar cron only re-discovers an
  // occurrence with NO workflow_runs row, the workflows cron advances its slot
  // and a task trigger is retired unless the result is retryable. A transient
  // refusal must therefore give the claim row back.
  test.each([
    ['calendarTriggers'],
    ['taskTriggers'],
    ['cron'],
  ] as const)('given a transient refusal for a fresh %s occurrence, should give the claim back (delete the row, no finalize) and report it RETRYABLE', async (table) => {
    const release = vi.fn();
    const result = await executeWorkflow(at(table, 60_000), { admit: refuse('too_many_in_flight') });

    expect(result).toMatchObject({
      success: false,
      error: 'AI credit gate denied: too_many_in_flight',
      retryable: true,
      refusal: { reason: 'too_many_in_flight', kind: 'transient' },
    });
    expect(result.skipped).toBeFalsy();
    expect(result.runId).toBeUndefined();
    expect(mockDelete).toHaveBeenCalledTimes(1);
    expect(mockUpdateSet).not.toHaveBeenCalled();
    expect(generateText).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  test('given a transient refusal for an occurrence older than 24h, should stop retrying and settle the claimed run as cancelled', async () => {
    const result = await executeWorkflow(at('taskTriggers', DAY + 60 * 60 * 1000), { admit: refuse('too_many_in_flight') });

    expect(result).toMatchObject({ runId: 'run_1', skipped: true, refusal: { kind: 'transient' } });
    expect(result.retryable).toBeFalsy();
    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled', error: 'AI credit gate denied: too_many_in_flight' }));
  });

  test.each([
    ['daily_cap_exceeded'],
    ['source_refused'],
  ] as const)('given %s on a FRESH scheduled occurrence, should settle it (terminal)', async (reason) => {
    const result = await executeWorkflow(at('taskTriggers', 60_000), { admit: refuse(reason) });

    expect(result).toMatchObject({ runId: 'run_1', skipped: true, refusal: { reason, kind: 'terminal' } });
    expect(result.retryable).toBeFalsy();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  test('given a transient refusal on a webhook fire (nothing re-fires it), should settle the run instead of dropping the event', async () => {
    const result = await executeWorkflow(at('webhookTriggers', 0), { admit: refuse('too_many_in_flight') });

    expect(result).toMatchObject({ runId: 'run_1', skipped: true, refusal: { reason: 'too_many_in_flight', kind: 'transient' } });
    expect(result.retryable).toBeFalsy();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  test.each([
    ['calendarTriggers'],
    ['taskTriggers'],
    ['cron'],
  ] as const)('given the gate itself throws for a fresh %s occurrence, should give the claim back and report it RETRYABLE (no refusal)', async (table) => {
    const result = await executeWorkflow(at(table, 60_000), { admit: vi.fn().mockRejectedValue(new Error('db down')) });

    expect(result).toMatchObject({ success: false, error: 'db down', retryable: true });
    expect(result.refusal).toBeUndefined();
    expect(mockDelete).toHaveBeenCalledTimes(1);
    expect(mockUpdateSet).not.toHaveBeenCalled();
    expect(generateText).not.toHaveBeenCalled();
  });

  test('given the gate keeps throwing past the 24h window, should fail the claimed run (finalized, not left running) so the occurrence stops being re-discovered', async () => {
    const result = await executeWorkflow(at('calendarTriggers', DAY + 60 * 60 * 1000), { admit: vi.fn().mockRejectedValue(new Error('db down')) });

    expect(result).toMatchObject({ success: false, error: 'db down', runId: 'run_1' });
    expect(result.retryable).toBeFalsy();
    expect(result.skipped).toBeFalsy();
    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', error: 'db down' }));
  });

  test('given the claim cannot be given back, should settle the run instead of leaving it running, and report it NOT retryable', async () => {
    mockDeleteWhere.mockRejectedValue(new Error('connection terminated'));

    const result = await executeWorkflow(at('calendarTriggers', 60_000), { admit: refuse('too_many_in_flight') });

    expect(result.retryable).toBeFalsy();
    expect(result.runId).toBe('run_1');
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ error: 'AI credit gate denied: too_many_in_flight' }));
  });

  test('is never consulted when the claim is lost to an in-flight run (an overlapping fire cannot record a refusal)', async () => {
    mockInsertReturning.mockResolvedValue([]);
    const admit = refuse('too_many_in_flight');

    const result = await executeWorkflow(at('cron', 60_000), { admit });

    expect(result.claimConflict).toBe(true);
    expect(admit).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });
});
