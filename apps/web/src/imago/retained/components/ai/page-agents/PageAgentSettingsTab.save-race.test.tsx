// @vitest-environment jsdom
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef, forwardRef, useState } from 'react';
import type { ComponentProps } from 'react';
import PageAgentSettingsTab, { type PageAgentSettingsTabRef } from './PageAgentSettingsTab';

const { patch } = vi.hoisted(() => ({ patch: vi.fn() }));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn(), patch }));
vi.mock('@/imago/retained/lib/ai/shared/hooks/useModelSettings', () => ({
  useModelSettings: () => ({ data: { chatModels: [] } }),
}));
vi.mock('@/imago/retained/lib/ai/shared/hooks/useAgentMembership', () => ({
  useAgentMembership: () => ({ membership: null, membershipUserRole: 'MEMBER', driveRoles: [], updateRole: vi.fn(), isSaving: false }),
}));
vi.mock('@/imago/retained/hooks/drive-envs/useDriveEnvs', () => ({ useDriveEnvs: () => ({ envs: [], isLoading: false }) }));
vi.mock('./AgentDrivesCard', () => ({ AgentDrivesCard: () => null }));
vi.mock('./AgentIntegrationsPanel', () => ({ AgentIntegrationsPanel: () => null }));

type Config = NonNullable<ComponentProps<typeof PageAgentSettingsTab>['config']>;
const initial: Config = { systemPrompt: 'old', enabledTools: [], availableTools: [], aiProvider: 'openai', aiModel: 'one', drivePrompt: 'Be brief' };

const Host = forwardRef<PageAgentSettingsTabRef, { onDirtyChange: (dirty: boolean) => void }>(({ onDirtyChange }, ref) => {
  const [config, setConfig] = useState(initial);
  const [provider, setProvider] = useState('openai');
  const [model, setModel] = useState('one');
  return (
    <PageAgentSettingsTab
      ref={ref}
      pageId="agent-1"
      driveId="drive-1"
      category="behavior"
      config={config}
      onConfigUpdate={(next) => setConfig((current) => (typeof next === 'function' ? next(current) : next))}
      onConfigRevalidate={() => undefined}
      selectedProvider={provider}
      selectedModel={model}
      onProviderChange={setProvider}
      onModelChange={setModel}
      onDirtyChange={onDirtyChange}
    />
  );
});
Host.displayName = 'Host';

/** The form with a save held open: `finish` lets the server answer. */
const open = () => {
  const form = createRef<PageAgentSettingsTabRef>();
  const onDirtyChange = vi.fn();
  let finish = (): void => {};
  patch.mockImplementation(() => new Promise<object>((resolve) => { finish = () => resolve({}); }));
  render(<Host ref={form} onDirtyChange={onDirtyChange} />);
  const prompt = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /system prompt|instructions/i });
  const save = async (nth: number) => {
    act(() => form.current?.submitForm());
    await waitFor(() => { if (patch.mock.calls.length < nth) throw new Error('not sent'); });
  };
  const finished = () => act(async () => { finish(); await Promise.resolve(); });
  return { prompt, save, finished, isDirty: () => onDirtyChange.mock.lastCall?.[0] as boolean };
};

const includeDrive = () =>
  screen.getByText('Include Drive Instructions').parentElement!.parentElement!.querySelector<HTMLElement>('[role="switch"]')!;

beforeEach(() => {
  patch.mockReset();
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(cleanup);

describe('PageAgentSettingsTab — edits made while a save runs (IMX-4.9)', () => {
  test('text typed on', async () => {
    const { prompt, save, finished, isDirty } = open();
    fireEvent.change(prompt(), { target: { value: 'first' } });
    await save(1);
    fireEvent.change(prompt(), { target: { value: 'first, and more' } });
    prompt().setSelectionRange(5, 5);
    await finished();
    const after = { text: prompt().value, cursor: prompt().selectionStart, dirty: isDirty() };
    await save(2);
    await finished();
    assert({
      given: 'more text typed while the first save runs, then a second save',
      should: 'keep the text, its cursor and the unsaved mark, then save it',
      actual: { after, sent: patch.mock.calls.map((call) => call[1] as unknown), dirty: isDirty(), text: prompt().value },
      expected: {
        after: { text: 'first, and more', cursor: 5, dirty: true },
        sent: [{ systemPrompt: 'first' }, { systemPrompt: 'first, and more' }],
        dirty: false,
        text: 'first, and more',
      },
    });
  });

  test('another field', async () => {
    const { prompt, save, finished, isDirty } = open();
    fireEvent.change(prompt(), { target: { value: 'first' } });
    await save(1);
    fireEvent.click(includeDrive());
    await finished();
    const dirty = isDirty();
    await save(2);
    await finished();
    assert({
      given: 'a different field changed while a save runs, then a second save',
      should: 'keep that change unsaved and then send it alone',
      actual: { dirty, second: patch.mock.calls[1][1] as unknown, text: prompt().value, after: isDirty() },
      expected: { dirty: true, second: { includeDrivePrompt: true }, text: 'first', after: false },
    });
  });

  test('nothing', async () => {
    const { prompt, save, finished, isDirty } = open();
    fireEvent.change(prompt(), { target: { value: 'first' } });
    await save(1);
    await finished();
    assert({
      given: 'no edit while the save runs',
      should: 'show the saved text with nothing unsaved',
      actual: { text: prompt().value, dirty: isDirty() },
      expected: { text: 'first', dirty: false },
    });
  });
});
