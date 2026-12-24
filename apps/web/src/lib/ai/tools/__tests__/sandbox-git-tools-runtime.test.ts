/** The production gate of the API-only GitHub tools: who may use them, asked without naming a machine. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import type { SandboxActorContext } from '@pagespace/lib/services/sandbox/tool-runners';

const gateSandboxToolCall = vi.hoisted(() => vi.fn());
const imagoExcludedDriveIds = vi.hoisted(() => vi.fn());
const createSandboxGitTools = vi.hoisted(() => vi.fn());
const runtime = vi.hoisted(() => ({
  buildRealSandboxRunDeps: vi.fn(), resolveSandboxActorContext: vi.fn(), productionResolveEnvironmentTarget: vi.fn(), productionSandboxGate: vi.fn(),
}));
vi.mock('@pagespace/db/db', () => ({ db: {} }));
vi.mock('@pagespace/lib/services/sandbox/tool-gate', () => ({ gateSandboxToolCall }));
vi.mock('@pagespace/lib/agents/imago-reach', () => ({ imagoExcludedDriveIds }));
vi.mock('../sandbox-tools-runtime', () => runtime);
vi.mock('../sandbox-git-tools', () => ({ createSandboxGitTools }));

import { buildGitSandboxTools, productionGitHubApiGate } from '../sandbox-git-tools-runtime';

const actor = credentialActor('u1', null);
const ctx: SandboxActorContext = {
  userId: 'u1', tenantId: 't1', driveId: 'd1', ownerId: 'o1', conversationId: 'c1', actorEmail: 'u@test.com', tier: 'free',
  requestOrigin: 'agent', agentPageId: 'agent-1', conversationKind: 'global',
};

beforeEach(() => {
  vi.resetAllMocks();
  gateSandboxToolCall.mockResolvedValue({ ok: true });
  imagoExcludedDriveIds.mockResolvedValue(new Set());
});

describe('productionGitHubApiGate', () => {
  it('asks the sandbox gate about the person, the agent and the drive, and about no machine', async () => {
    expect(await productionGitHubApiGate(ctx, actor)).toEqual({ ok: true });
    expect(gateSandboxToolCall).toHaveBeenCalledWith({
      actor, machineless: true, driveId: 'd1', ownerId: 'o1', tenantId: 't1', requestOrigin: 'agent', agentPageId: 'agent-1', tier: 'free',
    });
    expect(runtime.productionResolveEnvironmentTarget).not.toHaveBeenCalled();
  });

  it('passes a refusal on', async () => {
    const refusal = { ok: false, reason: 'insufficient_role', error: 'no' };
    gateSandboxToolCall.mockResolvedValue(refusal);
    expect(await productionGitHubApiGate(ctx, actor)).toEqual(refusal);
  });

  it('refuses a drive the person keeps the assistant out of', async () => {
    imagoExcludedDriveIds.mockResolvedValue(new Set(['d1']));
    expect(await productionGitHubApiGate(ctx, actor)).toMatchObject({ ok: false, reason: 'no_drive_access' });
    expect(gateSandboxToolCall).not.toHaveBeenCalled();
  });

  it('does not apply the assistant\'s exclusions to a page agent', async () => {
    imagoExcludedDriveIds.mockResolvedValue(new Set(['d1']));
    expect(await productionGitHubApiGate({ ...ctx, conversationKind: 'page' }, actor)).toEqual({ ok: true });
  });

  it('refuses an actor who is not the run\'s user', async () => {
    expect(await productionGitHubApiGate(ctx, credentialActor('u2', null))).toMatchObject({ ok: false, reason: 'error' });
    expect(gateSandboxToolCall).not.toHaveBeenCalled();
  });
});

it('the working-tree tools use the one environment resolver and the sandbox gate', () => {
  buildGitSandboxTools();
  expect(createSandboxGitTools).toHaveBeenCalledWith(expect.objectContaining({
    resolveEnvironment: runtime.productionResolveEnvironmentTarget, gate: runtime.productionSandboxGate, gateApi: productionGitHubApiGate,
  }));
});
