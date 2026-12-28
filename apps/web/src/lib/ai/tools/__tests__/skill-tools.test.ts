import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ToolExecutionContext } from '../../core/types';

const { mockLoadAvailableCommands, mockIsUserDriveMember, mockResolveBuiltin, mockResolveById, mockLoadAgentSkillSettings, mockPageDenied } =
  vi.hoisted(() => ({
    mockLoadAgentSkillSettings: vi.fn(),
    mockPageDenied: vi.fn(async () => false),
    mockLoadAvailableCommands: vi.fn(),
    mockIsUserDriveMember: vi.fn(),
    mockResolveBuiltin: vi.fn(),
    mockResolveById: vi.fn(),
  }));

vi.mock('@/lib/commands/available-commands', () => ({
  loadAvailableCommands: mockLoadAvailableCommands,
}));

vi.mock('@/lib/commands/agent-skill-settings-loader', () => ({
  loadAgentSkillSettings: mockLoadAgentSkillSettings,
}));

vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
  isUserDriveMember: mockIsUserDriveMember,
}));

vi.mock('../../core/command-resolver', () => ({
  resolveBuiltinInjection: mockResolveBuiltin,
  resolveCommandInjectionById: mockResolveById,
}));

vi.mock('../actor-permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../actor-permissions')>()),
  pageDeniedForActor: mockPageDenied,
}));

import { lostSkillsNotice, planPermittedSkill, skillTools } from '../skill-tools';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

type ExecuteFn = (
  input: { name: string },
  options: { experimental_context?: ToolExecutionContext }
) => Promise<string>;

const execute = skillTools.load_skill.execute as unknown as ExecuteFn;

const baseContext = { userId: 'user-1' , accessActor: credentialActor('user-1', null)} as ToolExecutionContext;

const builtinWinner = (trigger: string) => ({
  id: `builtin:${trigger}`,
  trigger,
  description: 'desc',
  scope: 'builtin' as const,
  type: 'builtin' as const,
  kind: 'skill' as const,
});

const userWinner = (trigger: string, id = 'cmd1234567890') => ({
  id,
  trigger,
  description: 'desc',
  scope: 'user' as const,
  type: 'document' as const,
});

const injectPlan = (trigger: string, dynamicContent?: string) => ({
  kind: 'inject' as const,
  injection: {
    commandId: `builtin:${trigger}`,
    trigger,
    label: trigger,
    scope: 'builtin' as const,
    description: 'desc',
    entryPage: null,
    children: [],
    dynamicContent,
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  mockIsUserDriveMember.mockResolvedValue(false);
  mockLoadAvailableCommands.mockResolvedValue({ winners: [], shadowed: [] });
});

describe('load_skill', () => {
  it('soft-degrades without authentication context (a load never fails the turn)', async () => {
    const result = await execute({ name: 'spreadsheets' }, {});
    expect(result).toContain('failed');
    expect(result).toContain('no authenticated user');
  });

  it('rejects malformed names before any lookup (hostile-input shape gate)', async () => {
    const result = await execute(
      { name: 'Not A Trigger!' },
      { experimental_context: baseContext }
    );
    expect(result).toContain('No skill or command named');
    expect(mockLoadAvailableCommands).not.toHaveBeenCalled();
  });

  it('loads a builtin skill through resolveBuiltinInjection', async () => {
    mockLoadAvailableCommands.mockResolvedValue({
      winners: [builtinWinner('spreadsheets')],
      shadowed: [],
    });
    mockResolveBuiltin.mockResolvedValue(injectPlan('spreadsheets', '# Sheet skill body'));

    const result = await execute(
      { name: 'spreadsheets' },
      { experimental_context: { ...baseContext, enabledTools: ['edit_sheet_cells'] } }
    );

    expect(mockResolveBuiltin).toHaveBeenCalledWith('spreadsheets', expect.objectContaining({ userId: 'user-1' }), { driveId: null });
    expect(result).toContain('<skill_instructions name="spreadsheets">');
    expect(result).toContain('# Sheet skill body');
    expect(result).toContain('load_skill("spreadsheets")');
  });

  it('given no agent skill access (Global Assistant), should load a built-in whatever the tool allowlist', async () => {
    mockLoadAvailableCommands.mockResolvedValue({
      winners: [builtinWinner('spreadsheets')],
      shadowed: [],
    });
    mockResolveBuiltin.mockResolvedValue(injectPlan('spreadsheets', 'body'));

    const result = await execute(
      { name: 'spreadsheets' },
      { experimental_context: { ...baseContext, enabledTools: ['read_page'] } }
    );

    expect(result).toContain('<skill_instructions');
    expect(mockResolveBuiltin).toHaveBeenCalled();
  });

  it('treats an unrestricted agent (no enabledTools allowlist) as eligible', async () => {
    mockLoadAvailableCommands.mockResolvedValue({
      winners: [builtinWinner('spreadsheets')],
      shadowed: [],
    });
    mockResolveBuiltin.mockResolvedValue(injectPlan('spreadsheets', 'body'));

    const result = await execute({ name: 'spreadsheets' }, { experimental_context: baseContext });
    expect(result).toContain('<skill_instructions');
  });

  it('loads a user command through the permission-checked by-id resolver', async () => {
    mockLoadAvailableCommands.mockResolvedValue({
      winners: [userWinner('release-checklist')],
      shadowed: [],
    });
    mockResolveById.mockResolvedValue({
      kind: 'inject',
      injection: {
        commandId: 'cmd1234567890',
        trigger: 'release-checklist',
        label: 'release-checklist',
        scope: 'user',
        description: 'desc',
        entryPage: {
          id: 'page-1',
          title: 'Checklist',
          type: 'DOCUMENT',
          serializedContent: 'step 1',
        },
        children: [{ id: 'child-1', title: 'Extra', type: 'DOCUMENT' }],
      },
    });

    const result = await execute(
      { name: 'release-checklist' },
      { experimental_context: baseContext }
    );

    expect(mockResolveById).toHaveBeenCalledWith('cmd1234567890', expect.objectContaining({ userId: 'user-1' }), 'release-checklist');
    expect(result).toContain('step 1');
    expect(result).toContain('NOT loaded');
    expect(result).toContain('child-1');
  });

  it('maps a permission-denied resolution to a soft unavailable message', async () => {
    mockLoadAvailableCommands.mockResolvedValue({
      winners: [userWinner('secret')],
      shadowed: [],
    });
    mockResolveById.mockResolvedValue({
      kind: 'skip',
      commandId: 'cmd1234567890',
      label: 'secret',
      reason: 'no_access',
    });

    const result = await execute({ name: 'secret' }, { experimental_context: baseContext });
    expect(result).toContain('could not be loaded');
    expect(result).toContain('no longer have access');
  });

  it('returns unavailable for an unknown name', async () => {
    const result = await execute({ name: 'nonexistent' }, { experimental_context: baseContext });
    expect(result).toContain('No skill or command named "nonexistent"');
  });

  it('only scopes to the drive when the sender is a member (degrades to personal)', async () => {
    mockIsUserDriveMember.mockResolvedValue(false);
    await execute(
      { name: 'anything' },
      {
        experimental_context: {
          ...baseContext,
          locationContext: { currentDrive: { id: 'drive-1', name: 'D', slug: 'd' } },
        },
      }
    );
    expect(mockLoadAvailableCommands).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }), null);

    mockIsUserDriveMember.mockResolvedValue(true);
    await execute(
      { name: 'anything' },
      {
        experimental_context: {
          ...baseContext,
          locationContext: { currentDrive: { id: 'drive-1', name: 'D', slug: 'd' } },
        },
      }
    );
    expect(mockLoadAvailableCommands).toHaveBeenLastCalledWith(expect.objectContaining({ userId: 'user-1' }), 'drive-1');
  });

  it('degrades unexpected errors to a soft failure string (never throws mid-turn)', async () => {
    mockLoadAvailableCommands.mockResolvedValue({ winners: [builtinWinner('spreadsheets')], shadowed: [] });
    mockResolveBuiltin.mockRejectedValue(new Error('db down'));
    const result = await execute({ name: 'spreadsheets' }, { experimental_context: baseContext });
    expect(result).toContain('failed unexpectedly');
  });

  it('given the command list cannot load, should still offer the built-in skills and no user command', async () => {
    mockLoadAvailableCommands.mockRejectedValue(new Error('db down'));
    mockResolveBuiltin.mockResolvedValue(injectPlan('spreadsheets', 'body'));

    expect(await execute({ name: 'spreadsheets' }, { experimental_context: baseContext })).toContain('<skill_instructions');
    expect(await execute({ name: 'release-checklist' }, { experimental_context: baseContext })).toContain('No skill or command named');
  });
});

describe('load_skill — the agent\'s skill access', () => {
  const agentContext = (enabledSkills: string[] | null, availableTools?: string[]): ToolExecutionContext => ({
    ...baseContext,
    skillAccess: { settings: { enabledSkills, pinnedSkills: [] }, availableTools },
  });

  it('given a skill the owner did not select, should refuse to load it', async () => {
    mockLoadAvailableCommands.mockResolvedValue({
      winners: [builtinWinner('spreadsheets'), userWinner('release-checklist')],
      shadowed: [],
    });

    const builtin = await execute({ name: 'spreadsheets' }, { experimental_context: agentContext(['release-checklist']) });
    expect(builtin).toContain('No skill or command named "spreadsheets" is available to this agent');
    expect(mockResolveBuiltin).not.toHaveBeenCalled();

    mockLoadAvailableCommands.mockResolvedValue({ winners: [userWinner('release-checklist')], shadowed: [] });
    const command = await execute({ name: 'release-checklist' }, { experimental_context: agentContext(['spreadsheets']) });
    expect(command).toContain('No skill or command named');
    expect(mockResolveById).not.toHaveBeenCalled();
  });

  it('given a built-in skill whose tools the agent lacks, should refuse to load it', async () => {
    mockLoadAvailableCommands.mockResolvedValue({ winners: [builtinWinner('spreadsheets')], shadowed: [] });

    const result = await execute(
      { name: 'spreadsheets' },
      { experimental_context: agentContext(null, ['read_page', 'load_skill']) }
    );

    expect(result).toContain('No skill or command named');
    expect(mockResolveBuiltin).not.toHaveBeenCalled();
  });

  it('given a selected skill the agent\'s tools support, should load it', async () => {
    mockLoadAvailableCommands.mockResolvedValue({ winners: [builtinWinner('spreadsheets')], shadowed: [] });
    mockResolveBuiltin.mockResolvedValue(injectPlan('spreadsheets', 'body'));

    const result = await execute(
      { name: 'spreadsheets' },
      { experimental_context: agentContext(['spreadsheets'], ['read_sheet', 'load_skill']) }
    );

    expect(result).toContain('<skill_instructions name="spreadsheets">');
  });

  it('given a page agent run with no precomputed access (workflow, consult), should answer to the agent\'s stored settings', async () => {
    mockLoadAvailableCommands.mockResolvedValue({ winners: [builtinWinner('spreadsheets')], shadowed: [] });
    mockLoadAgentSkillSettings.mockResolvedValue({ enabledSkills: [], pinnedSkills: [] });

    const result = await execute(
      { name: 'spreadsheets' },
      { experimental_context: { ...baseContext, chatSource: { type: 'page', agentPageId: 'agent-1' }, enabledTools: null } }
    );

    expect(mockLoadAgentSkillSettings).toHaveBeenCalledWith('agent-1');
    expect(result).toContain('No skill or command named');
  });

  it('given the owner\'s Imago, should keep full access without reading settings', async () => {
    mockLoadAvailableCommands.mockResolvedValue({ winners: [builtinWinner('spreadsheets')], shadowed: [] });
    mockResolveBuiltin.mockResolvedValue(injectPlan('spreadsheets', 'body'));

    const result = await execute(
      { name: 'spreadsheets' },
      { experimental_context: { ...baseContext, chatSource: { type: 'page', agentPageId: 'imago-1' }, isOwnerImagoTurn: true } }
    );

    expect(mockLoadAgentSkillSettings).not.toHaveBeenCalled();
    expect(result).toContain('<skill_instructions');
  });
});

describe('planPermittedSkill', () => {
  const personal = {
    name: 'release', description: 'd', scope: 'user' as const, commandId: 'cmd-7', entryPageId: 'page-7', pinned: false,
  };

  it('resolves that exact skill by id, without looking its name up again', async () => {
    mockResolveById.mockResolvedValue(injectPlan('release', 'body'));
    expect(await planPermittedSkill(personal, baseContext)).toMatchObject({ kind: 'inject' });
    expect(mockResolveById).toHaveBeenCalledWith('cmd-7', expect.anything(), 'release');
    expect(mockLoadAvailableCommands).not.toHaveBeenCalled();
  });

  it('gives nothing when the actor may not read its entry page', async () => {
    mockPageDenied.mockResolvedValueOnce(true);
    expect(await planPermittedSkill(personal, baseContext)).toBeNull();
    expect(mockPageDenied).toHaveBeenCalledWith(baseContext, 'page-7');
    expect(mockResolveById).not.toHaveBeenCalled();
  });
});

describe('lostSkillsNotice (#3548)', () => {
  const tools = ['load_skill', 'edit_sheet_cells'];

  beforeEach(() => {
    mockPageDenied.mockResolvedValue(false);
    mockLoadAvailableCommands.mockResolvedValue({
      winners: [builtinWinner('spreadsheets'), builtinWinner('writing-documents'), { ...userWinner('mine'), entryPageId: 'page-1' }],
      shadowed: [],
    });
    mockResolveBuiltin.mockImplementation(async (name: string) => injectPlan(name, 'body'));
    mockResolveById.mockImplementation(async (_id: string, _actor: unknown, name: string) => injectPlan(name));
  });

  it('is empty, and reads nothing, when no skill was lost', async () => {
    expect(await lostSkillsNotice([], baseContext, tools)).toBe('');
    expect(mockLoadAvailableCommands).not.toHaveBeenCalled();
  });

  it('names every lost skill in one notice that says to call load_skill', async () => {
    const notice = await lostSkillsNotice(['spreadsheets', 'mine'], baseContext, tools);
    expect(notice).toContain('"spreadsheets", "mine"');
    expect(notice).toContain('Call load_skill again');
  });

  it('is empty, and reads nothing, for an agent without load_skill', async () => {
    expect(await lostSkillsNotice(['spreadsheets'], baseContext, ['edit_sheet_cells'])).toBe('');
    expect(mockLoadAvailableCommands).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ['is no longer offered to the person', () => mockLoadAvailableCommands.mockResolvedValue({ winners: [builtinWinner('spreadsheets')], shadowed: [] })],
    ['sits on a page the agent is kept out of', () => mockPageDenied.mockResolvedValue(true)],
    ['no longer resolves', () => mockResolveById.mockResolvedValue({ kind: 'skip', commandId: 'c', label: 'mine', reason: 'no_access' })],
  ])('does not name a skill that %s', async (_why, remove) => {
    remove();
    const notice = await lostSkillsNotice(['spreadsheets', 'mine'], baseContext, tools);
    expect(notice).toContain('"spreadsheets"');
    expect(notice).not.toContain('"mine"');
  });

  it("does not name a skill the agent's owner deselected", async () => {
    const context = { ...baseContext, skillAccess: { settings: { enabledSkills: ['mine'], pinnedSkills: [] }, availableTools: tools } } as ToolExecutionContext;
    expect(await lostSkillsNotice(['spreadsheets'], context, tools)).toBe('');
  });

  it('still names a skill when whether it loads cannot be checked: silence is the worse mistake', async () => {
    mockResolveById.mockRejectedValue(new Error('db down'));
    expect(await lostSkillsNotice(['mine'], baseContext, tools)).toContain('"mine"');
  });
});
