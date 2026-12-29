// @vitest-environment jsdom
import '@/test/imago-setup';
import { describe, test, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SWRConfig, mutate as globalMutate } from 'swr';
import { assert } from '@/test/riteway';
import { useEditingStore } from '@/stores/useEditingStore';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: vi.fn(),
  put: vi.fn(),
  del: vi.fn(),
}));

import { toast } from 'sonner';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { TaskAgentTriggersDialog, statusToneClass } from '@/components/layout/middle-content/page-views/task-list/TaskAgentTriggersDialog';

const TASK_ID = 'task-1';
const PAGE_ID = 'page-1';
const DRIVE_ID = 'drive-1';
const TRIGGERS_URL = `/api/tasks/${TASK_ID}/triggers`;

const remoteTrigger = () => ({
  id: 'trig-1',
  triggerType: 'due_date' as const,
  agentPageId: 'agent-1',
  prompt: 'remote-prompt',
  isEnabled: true,
  lastFiredAt: null,
  lastFireError: null,
});

const remoteAgent = () => ({ id: 'agent-1', title: 'Triage Bot' });

const cannedFetch = (extra: Record<string, unknown> = {}) =>
  vi.mocked(fetchWithAuth).mockImplementation(async (...args: unknown[]) => {
    const url = String(args[0]);
    if (url.endsWith('/triggers')) {
      return new Response(JSON.stringify({ triggers: [{ ...remoteTrigger(), ...extra }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/agents')) {
      return new Response(JSON.stringify({ agents: [remoteAgent()] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200 });
  });

const renderDialog = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <TaskAgentTriggersDialog
        open
        onOpenChange={() => {}}
        taskId={TASK_ID}
        taskTitle="Some task"
        pageId={PAGE_ID}
        driveId={DRIVE_ID}
        hasDueDate
      />
    </SWRConfig>,
  );

describe('statusToneClass', () => {
  test('error status maps to destructive tone', () => {
    assert({
      given: 'last-run status = "error"',
      should: 'return the destructive tone class',
      actual: statusToneClass('error'),
      expected: 'text-xs text-destructive',
    });
  });

  test('non-error statuses map to muted tone', () => {
    assert({
      given: 'last-run status values that are not "error"',
      should: 'return the muted-foreground tone class',
      actual: (['success', 'never_run'] as const).map(statusToneClass),
      expected: [
        'text-xs text-muted-foreground',
        'text-xs text-muted-foreground',
      ],
    });
  });
});

describe('TaskAgentTriggersDialog — editing-store contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useEditingStore.getState().clearAllSessions();
    cannedFetch();
  });

  test('preserves in-flight prompt text across a remote refetch', async () => {
    renderDialog();

    const promptInput = (await waitFor(() =>
      screen.getByDisplayValue('remote-prompt'),
    )) as HTMLTextAreaElement;

    await userEvent.clear(promptInput);
    await userEvent.type(promptInput, 'in-flight typing');

    assert({
      given: 'the user has typed into the prompt textarea while the dialog is open',
      should: 'show the typed text in the textarea (sanity check before remote refetch)',
      actual: promptInput.value,
      expected: 'in-flight typing',
    });

    await act(async () => {
      await globalMutate(TRIGGERS_URL);
      await new Promise((r) => setTimeout(r, 50));
    });

    assert({
      given: 'a remote task_updated arrives while the dialog is open with unsaved prompt text',
      should: 'preserve the in-progress prompt text rather than refetching and clobbering it',
      actual: promptInput.value,
      expected: 'in-flight typing',
    });
  });
});

describe('TaskAgentTriggersDialog — who it runs as after saving', () => {
  const NOTICE = 'After you save, this will run as you, with your access and sign-ins.';
  const shownAfter = async (runsAsSomeoneElse: boolean) => {
    vi.clearAllMocks();
    useEditingStore.getState().clearAllSessions();
    cannedFetch({ instructionPageId: null, contextPageIds: [], runsAsSomeoneElse });
    const { unmount } = renderDialog();
    const prompt = await waitFor(() => screen.getByDisplayValue('remote-prompt'));
    const shown = [screen.queryByText(NOTICE) !== null];
    await userEvent.type(prompt, ' more');
    shown.push(screen.queryByText(NOTICE) !== null);
    await userEvent.type(prompt, '{Backspace>5}');
    shown.push(screen.queryByText(NOTICE) !== null);
    unmount();
    return shown;
  };

  test('shown only while the edit would move it', async () => {
    assert({
      given: 'a trigger that runs as someone else: opened, changed, then changed back',
      should: 'show the line only while it is changed',
      actual: await shownAfter(true),
      expected: [false, true, false],
    });
    assert({
      given: 'a trigger that already runs as the person editing',
      should: 'never show the line',
      actual: await shownAfter(false),
      expected: [false, false, false],
    });
  });
});

describe('TaskAgentTriggersDialog — a trigger that was switched off', () => {
  test('says why, for every reason that is not a failed run', async () => {
    const shown: boolean[] = [];
    for (const reason of ['Task moved to trash', 'Drive moved to trash', 'The due date had passed before this could run', 'The task was completed too long ago to run this now',
      'The task was completed before its due date, so this did not run.', 'The task was reopened before this could run.', "The task's due date was removed, so this did not run.", "The person this runs as can't open the task any more."]) {
      vi.clearAllMocks();
      useEditingStore.getState().clearAllSessions();
      cannedFetch({ isEnabled: false, lastFireError: reason });
      const { unmount } = renderDialog();
      shown.push(await waitFor(() => screen.getByText(reason)).then(() => true, () => false));
      unmount();
    }
    assert({
      given: 'a trigger that was switched off without anyone doing so',
      should: 'show the reason',
      actual: shown,
      expected: Array(8).fill(true),
    });
  });
});

describe('TaskAgentTriggersDialog — saving a trigger that already started', () => {
  const TEXT = /^Saved, but it has already started for this due date/;
  const shownAfterSave = async (lastFiredAt: string | null) => {
    vi.clearAllMocks();
    useEditingStore.getState().clearAllSessions();
    cannedFetch({ lastFiredAt });
    const { unmount } = renderDialog();
    await userEvent.click(await screen.findByRole('button', { name: 'Update' }));
    await waitFor(() => { if (vi.mocked(toast.success).mock.calls.length === 0) throw new Error('not saved yet'); });
    const shown = screen.queryByText(TEXT) !== null;
    unmount();
    return shown;
  };

  test('says that it needs a later due date to run again, and only then', async () => {
    assert({
      given: 'a due-date trigger that had started when it was saved, and one that had not',
      should: 'say so for the first',
      actual: [await shownAfterSave('2026-12-28T00:00:00Z'), await shownAfterSave(null)],
      expected: [true, false],
    });
  });
});

describe('TaskAgentTriggersDialog — a trigger nothing could pay for', () => {
  test('says so while it is off, without switching it on first', async () => {
    vi.clearAllMocks();
    useEditingStore.getState().clearAllSessions();
    cannedFetch({ isEnabled: false, lastFiredAt: '2026-12-28T00:00:00Z', lastFireError: 'AI credit gate denied: source_refused (no_drive_wallet)' });
    renderDialog();
    const note = await waitFor(() => screen.getByTestId('automation-skip-note'));
    assert({
      given: 'a trigger switched off because its drive has no wallet',
      should: 'show why',
      actual: note.textContent,
      expected: 'Skipped: this drive has no wallet to run automations from.',
    });
  });
});
