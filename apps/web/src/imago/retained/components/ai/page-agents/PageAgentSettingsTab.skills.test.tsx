// @vitest-environment jsdom
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef, forwardRef, useState } from 'react';
import type { ComponentProps } from 'react';
import PageAgentSettingsTab, { type PageAgentSettingsTabRef } from './PageAgentSettingsTab';

const { patch, imago } = vi.hoisted(() => ({
  patch: vi.fn(),
  imago: { agents: undefined as { key: string; pageId: string }[] | undefined },
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn(), patch }));
vi.mock('@/lib/ai/shared/hooks/useModelSettings', () => ({
  useModelSettings: () => ({ data: { chatModels: [] } }),
}));
vi.mock('@/lib/ai/shared/hooks/useAgentMembership', () => ({
  useAgentMembership: () => ({ membership: null, membershipUserRole: 'MEMBER', driveRoles: [], updateRole: vi.fn(), isSaving: false }),
}));
vi.mock('@/imago/retained/hooks/drive-envs/useDriveEnvs', () => ({
  useDriveEnvs: () => ({ envs: [], isLoading: false }),
}));
vi.mock('@/imago/ui/chat/use-chat-data/use-chat-data', () => ({ useImagoAgents: () => imago }));
vi.mock('@/components/ai/page-agents/AgentDrivesCard', () => ({ AgentDrivesCard: () => null }));
vi.mock('./AgentIntegrationsPanel', () => ({ AgentIntegrationsPanel: () => null }));

type Config = NonNullable<ComponentProps<typeof PageAgentSettingsTab>['config']>;

const saved: Config = {
  systemPrompt: '',
  enabledTools: [],
  availableTools: [],
  aiProvider: 'openai',
  aiModel: 'openai/gpt-6-luna',
  enabledSkills: ['alpha', 'beta'],
  pinnedSkills: ['beta'],
  availableSkills: ['alpha', 'beta', 'gamma'].map((name) => ({ name, description: `${name} playbook`, scope: 'drive' as const })),
};

const TOOLS = { availableTools: [{ name: 'read_sheet', description: 'Read a sheet' }], enabledSkills: null, pinnedSkills: [] };

const Host = forwardRef<PageAgentSettingsTabRef, { initial: Config; onDirtyChange: (dirty: boolean) => void }>(
  ({ initial, onDirtyChange }, ref) => {
    const [config, setConfig] = useState(initial);
    return (
      <PageAgentSettingsTab
        ref={ref}
        pageId="agent-1"
        driveId="drive-1"
        category="tools"
        config={config}
        onConfigUpdate={(next) => setConfig((current) => (typeof next === 'function' ? next(current) : next))}
        onConfigRevalidate={() => undefined}
        selectedProvider="openai"
        selectedModel="openai/gpt-6-luna"
        onProviderChange={() => undefined}
        onModelChange={() => undefined}
        onDirtyChange={onDirtyChange}
      />
    );
  },
);
Host.displayName = 'Host';

const open = (initial: Config = saved) => {
  const form = createRef<PageAgentSettingsTabRef>();
  const onDirtyChange = vi.fn();
  render(<Host ref={form} initial={initial} onDirtyChange={onDirtyChange} />);
  return { form, isDirty: () => onDirtyChange.mock.lastCall?.[0] === true };
};

const limit = () => screen.getByRole('switch', { name: 'Only selected skills' });

/** What the Skills section shows: the ticked skills (null when not limited) and the pinned ones. */
const shown = () => ({
  ticked: limit().getAttribute('aria-checked') === 'true'
    ? screen.getAllByRole('checkbox', { name: /^Allow / }).filter((box) => box.getAttribute('aria-checked') === 'true').map((box) => box.getAttribute('aria-label')?.replace('Allow ', ''))
    : null,
  pinned: screen.queryAllByRole('button', { name: /^Unpin / }).map((button) => button.getAttribute('aria-label')?.replace('Unpin ', '')),
});

const save = async (form: { current: PageAgentSettingsTabRef | null }) => {
  act(() => form.current?.submitForm());
  await waitFor(() => {
    if (patch.mock.calls.length === 0) throw new Error('not saved yet');
  });
  return patch.mock.calls[0];
};

beforeEach(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  imago.agents = [{ key: 'imago', pageId: 'imago-page' }];
  patch.mockReset();
  patch.mockResolvedValue({});
});
afterEach(cleanup);

describe('PageAgentSettingsTab — Skills (IMX-3.17)', () => {
  test('shows the saved choices', () => {
    const { isDirty } = open();
    assert({
      given: 'an agent limited to two skills, one of them pinned',
      should: 'show those choices with nothing unsaved',
      actual: { ...shown(), dirty: isDirty() },
      expected: { ticked: ['alpha', 'beta'], pinned: ['beta'], dirty: false },
    });
  });

  test('saves which skills the agent may use, and only that', async () => {
    const { form, isDirty } = open();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow gamma' }));
    const dirty = isDirty();
    assert({
      given: 'a third skill ticked and saved',
      should: 'mark the form unsaved and send only the new list of skills',
      actual: { dirty, sent: await save(form) },
      expected: { dirty: true, sent: ['/api/pages/agent-1/agent-config', { enabledSkills: ['alpha', 'beta', 'gamma'] }] },
    });
  });

  test('saves a pin, and only that', async () => {
    const { form } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Pin alpha' }));
    assert({
      given: 'a skill pinned and saved',
      should: 'send only the pinned skills',
      actual: await save(form),
      expected: ['/api/pages/agent-1/agent-config', { pinnedSkills: ['beta', 'alpha'] }],
    });
  });

  test('unticking a pinned skill also drops its pin', async () => {
    const { form } = open();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow beta' }));
    assert({
      given: 'a pinned skill unticked and saved',
      should: 'send both lists without it',
      actual: (await save(form))[1],
      expected: { enabledSkills: ['alpha'], pinnedSkills: [] },
    });
  });

  test('lifting the limit saves null', async () => {
    const { form } = open();
    fireEvent.click(limit());
    assert({
      given: 'the limit switched off and saved',
      should: 'send null, which allows every skill',
      actual: (await save(form))[1],
      expected: { enabledSkills: null },
    });
  });

  test('limiting starts from every skill the agent can use today', () => {
    open({ ...saved, enabledSkills: null, pinnedSkills: [] });
    const before = shown();
    fireEvent.click(limit());
    assert({
      given: 'an agent with no limit, then the limit switched on',
      should: 'start with every skill ticked',
      actual: { before: before.ticked, after: shown().ticked },
      expected: { before: null, after: ['alpha', 'beta', 'gamma'] },
    });
  });

  test('a pinned skill the viewer cannot see', async () => {
    const { form } = open({ ...saved, enabledSkills: null, pinnedSkills: ['gone', 'beta'] });
    const before = shown().pinned;
    fireEvent.click(screen.getByRole('button', { name: 'Unpin gone' }));
    assert({
      given: 'a pin whose skill was removed, or is someone else’s, then unpinned and saved',
      should: 'show it so it can be unpinned, and send the pins without it',
      actual: { before, sent: (await save(form))[1] },
      expected: { before: ['beta', 'gone'], sent: { pinnedSkills: ['beta'] } },
    });
  });

  test('unticking a skill the viewer cannot see', async () => {
    const { form } = open({ ...saved, enabledSkills: ['alpha', 'gone'], pinnedSkills: [] });
    const gone = () => screen.queryByRole('checkbox', { name: 'Allow gone' })?.getAttribute('aria-checked') ?? null;
    const before = gone();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow gone' }));
    const unticked = gone();
    const sent = (await save(form))[1];
    await waitFor(() => { if (gone() !== null) throw new Error('still listed'); });
    assert({
      given: 'a skill that was removed, or is someone else’s, unticked and then saved',
      should: 'keep its row, so it can be ticked again, until the save',
      actual: { before, unticked, sent, after: gone() },
      expected: { before: 'true', unticked: 'false', sent: { enabledSkills: ['alpha'] }, after: null },
    });
  });

  test('an agent with no tools', async () => {
    const sheets = { name: 'sheets', description: 'Sheets playbook', scope: 'builtin' as const, requiredTools: ['read_sheet'] };
    const { form } = open({
      ...saved, enabledTools: null, availableTools: [{ name: 'read_sheet', description: 'Read a sheet' }],
      enabledSkills: null, pinnedSkills: [], availableSkills: [...(saved.availableSkills ?? []), sheets],
    });
    const state = () => ({
      needsTool: screen.queryByText('Needs read_sheet') !== null,
      usable: screen.getByText(/skills usable/).textContent?.split(' · ')[0],
      tools: screen.getByText(/^No tool limit|^Selected /).textContent?.split(/[.:]/)[0],
    });
    const before = state();
    fireEvent.click(screen.getByRole('button', { name: 'Deselect All' }));
    const after = state();
    assert({
      given: 'an agent with no tool limit, then every tool deselected and saved',
      should: 'mark the skill that needs a tool, and send no tools rather than no limit',
      actual: { before, after, sent: (await save(form))[1] },
      expected: {
        before: { needsTool: false, usable: '4 of 4 skills usable', tools: 'No tool limit' },
        after: { needsTool: true, usable: '3 of 4 skills usable', tools: 'Selected 0 of 1 tools' },
        sent: { enabledTools: [] },
      },
    });
  });

  test('unpinning a skill the viewer cannot see, before saving', () => {
    const { isDirty } = open({ ...saved, enabledSkills: null, pinnedSkills: ['gone'] });
    fireEvent.click(screen.getByRole('button', { name: 'Unpin gone' }));
    fireEvent.click(limit());
    const limited = shown();
    fireEvent.click(limit());
    fireEvent.click(screen.getByRole('button', { name: 'Pin gone' }));
    assert({
      given: 'it unpinned, the limit switched on and off again, then pinned again',
      should: 'not tick it when the limit starts, and end with nothing unsaved',
      actual: { limited, after: shown(), dirty: isDirty() },
      expected: {
        limited: { ticked: ['alpha', 'beta', 'gamma'], pinned: [] },
        after: { ticked: null, pinned: ['gone'] },
        dirty: false,
      },
    });
  });

  test.each([['a list', ['read_sheet']], ['no tools', []]])('No Limit on an agent saved with %s', async (given, enabledTools) => {
    const { form } = open({ ...saved, ...TOOLS, enabledTools });
    fireEvent.click(screen.getByRole('button', { name: 'No Limit' }));
    assert({ given, should: 'send no limit', actual: (await save(form))[1], expected: { enabledTools: null } });
  });

  test('every tool deselected, then one ticked and unticked', async () => {
    const { form } = open({ ...saved, ...TOOLS, enabledTools: null });
    fireEvent.click(screen.getByRole('button', { name: 'Deselect All' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'read_sheet' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'read_sheet' }));
    assert({
      given: 'an agent saved with no limit',
      should: 'send no tools, the last choice made',
      actual: (await save(form))[1],
      expected: { enabledTools: [] },
    });
  });

  test('the skills limit switched off on an agent saved with no skills', async () => {
    const { form } = open({ ...saved, enabledSkills: [], pinnedSkills: [] });
    fireEvent.click(limit());
    assert({ given: 'an empty list of skills', should: 'send no limit', actual: (await save(form))[1], expected: { enabledSkills: null } });
  });

  test('Imago’s own settings', () => {
    const offered = () => screen.queryByRole('switch', { name: 'Only selected skills' }) !== null;
    imago.agents = [{ key: 'imago', pageId: 'agent-1' }];
    open();
    const forImago = offered();
    cleanup();
    imago.agents = undefined;
    open();
    assert({
      given: 'Imago’s own page, then a page not yet known to be another agent’s',
      should: 'offer no choice of skills: Imago always has every one',
      actual: { forImago, unknown: offered() },
      expected: { forImago: false, unknown: false },
    });
  });

  test('Discard brings the saved choices back', () => {
    const { form, isDirty } = open();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow beta' }));
    const edited = shown();
    act(() => form.current?.discardChanges());
    assert({
      given: 'an unticked skill, then Discard',
      should: 'show the saved skills and pins with nothing unsaved',
      actual: { edited, after: shown(), dirty: isDirty() },
      expected: {
        edited: { ticked: ['alpha'], pinned: [] },
        after: { ticked: ['alpha', 'beta'], pinned: ['beta'] },
        dirty: false,
      },
    });
  });
});

describe('PageAgentSettingsTab — saved tools', () => {
  test('Select All keeps a saved tool the agent was given', async () => {
    const { form } = open({ ...saved, ...TOOLS, enabledTools: ['tool__quote_job'] });
    const listed = screen.getByRole('checkbox', { name: /tool__quote_job/ }).getAttribute('aria-checked');
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    const [, body] = await save(form);
    assert({
      given: 'an agent holding a saved tool, which is in no registry',
      should: 'show it ticked, and save it along with every listed tool',
      actual: { listed, enabledTools: body.enabledTools },
      expected: { listed: 'true', enabledTools: ['read_sheet', 'tool__quote_job'] },
    });
  });
});
