// @vitest-environment jsdom
import '@/test/imago-setup';
import { describe, test, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SWRConfig, useSWRConfig } from 'swr';
import { assert } from '@/test/riteway';
import { useEditingStore } from '@/stores/useEditingStore';
import { CalendarEvent, CalendarEventAttendee } from '@/components/calendar/calendar-types';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: vi.fn(),
  put: vi.fn(),
  del: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
}));

// TriggerPagePicker fetches from auth-fetch internally; stub it so the
// Advanced disclosure doesn't crash trying to load pages mid-test.
vi.mock(
  '@/components/layout/middle-content/page-views/task-list/TriggerPagePicker',
  () => ({
    TriggerPagePicker: () => null,
  }),
);

import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import * as authStoreModule from '@/stores/useAuthStore';
import { EventModal } from './EventModal';

const DRIVE_ID = 'drive-1';
const EVENT_ID = 'evt-1';
const TRIGGER_URL = `/api/calendar/events/${EVENT_ID}/triggers`;

const remoteAgent = () => ({ id: 'agent-1', title: 'Triage Bot' });

const remoteTrigger = () => ({
  id: 'trig-1',
  agentPageId: 'agent-1',
  prompt: 'remote-prompt',
  instructionPageId: null,
  contextPageIds: [],
  lastFiredAt: null,
  lastFireError: null,
  switchedOffReason: null,
});

const baseEvent = (overrides: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id: EVENT_ID,
  driveId: DRIVE_ID,
  createdById: 'user-1',
  pageId: null,
  title: 'Standup',
  description: null,
  location: null,
  startAt: '2026-05-04T15:00:00Z',
  endAt: '2026-05-04T16:00:00Z',
  allDay: false,
  timezone: 'UTC',
  recurrenceRule: null,
  visibility: 'DRIVE',
  color: 'default',
  syncedFromGoogle: false,
  googleSyncReadOnly: null,
  createdAt: '2026-05-04T00:00:00Z',
  updatedAt: '2026-05-04T00:00:00Z',
  createdBy: { id: 'user-1', name: 'Test', image: null },
  attendees: [],
  ...overrides,
});

const cannedFetch = (opts: { trigger?: unknown; agents?: unknown } = {}) =>
  vi.mocked(fetchWithAuth).mockImplementation(async (...args: unknown[]) => {
    const url = String(args[0]);
    if (url.endsWith('/triggers')) {
      return new Response(
        JSON.stringify({ trigger: opts.trigger === undefined ? remoteTrigger() : opts.trigger }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/agents')) {
      return new Response(
        JSON.stringify({ agents: opts.agents ?? [remoteAgent()] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 200 });
  });

interface RenderOpts {
  event?: CalendarEvent | null;
  context?: 'user' | 'drive';
  driveId?: string;
  onSave?: (data: unknown) => Promise<void>;
}

// The modal renders inside its own SWR cache (`provider`), which the global `mutate` never reaches, so a
// test that wants a refetch must use the `mutate` bound to THAT cache. This child hands it out.
let scopedMutate: ReturnType<typeof useSWRConfig>['mutate'] | null = null;
const CaptureScopedMutate = () => {
  scopedMutate = useSWRConfig().mutate;
  return null;
};

const renderModal = (opts: RenderOpts = {}) => {
  const onSave = opts.onSave ?? (async () => undefined);
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <CaptureScopedMutate />
      <EventModal
        isOpen
        onClose={() => {}}
        event={opts.event ?? null}
        defaultValues={null}
        onSave={onSave}
        driveId={opts.driveId ?? DRIVE_ID}
        context={opts.context ?? 'drive'}
      />
    </SWRConfig>,
  );
};

const firstSavePayload = async (
  onSave: ReturnType<typeof vi.fn>,
): Promise<{ agentTrigger?: unknown }> => {
  await waitFor(() => {
    if (!onSave.mock.calls.length) throw new Error('onSave not called');
  });
  return onSave.mock.calls[0][0] as { agentTrigger?: unknown };
};

describe('EventModal — agent trigger disclosure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useEditingStore.getState().clearAllSessions();
    cannedFetch();
  });

  test('hides agent disclosure entirely for personal events', async () => {
    renderModal({ context: 'user', driveId: undefined, event: null });

    await waitFor(() => {
      screen.getByText(/New Event/i);
    });

    assert({
      given: 'a personal calendar context (no driveId)',
      should: 'not render the Agent trigger disclosure button',
      actual: screen.queryByRole('button', { name: /Agent trigger/i }),
      expected: null,
    });
  });

  test('says why an agent that has left the drive no longer runs', async () => {
    const reason = 'Its agent and its workflow are no longer in the same drive.';
    cannedFetch({ trigger: { ...remoteTrigger(), agentPageId: 'gone', lastFiredAt: '2026-05-04T15:00:00Z', switchedOffReason: reason } });
    renderModal({ event: baseEvent() });
    await userEvent.click(await screen.findByRole('button', { name: /Agent trigger/i }));

    assert({
      given: 'an event whose agent has moved to another drive',
      should: 'show the reason',
      actual: (await screen.findByText(reason)).textContent,
      expected: reason,
    });
    assert({
      given: 'a last run that went well',
      should: 'still show it as one',
      actual: screen.getByText(/Last run:/).textContent?.startsWith('Last run: success'),
      expected: true,
    });
  });

  test('renders agent disclosure collapsed by default with Off label', async () => {
    cannedFetch({ trigger: null });

    renderModal({ event: null });

    const trigger = await screen.findByRole('button', { name: /Agent trigger\s*Off/i });

    assert({
      given: 'a new drive event with no trigger configured',
      should: 'render the disclosure header collapsed and labeled "Off"',
      actual: !!trigger,
      expected: true,
    });

    assert({
      given: 'a collapsed disclosure',
      should: 'not show the inline AgentTriggerSection (Run agent at event start label hidden)',
      actual: screen.queryByText(/Run agent at event start/i),
      expected: null,
    });
  });

  test('prefills agent value and header label when editing an event with an existing trigger', async () => {
    renderModal({ event: baseEvent() });

    await waitFor(() => {
      screen.getByRole('button', { name: /Agent trigger\s*Triage Bot at start/i });
    });

    assert({
      given: 'an event whose trigger row resolves to agent "Triage Bot"',
      should: 'show that agent name in the disclosure header',
      actual: !!screen.queryByRole('button', { name: /Triage Bot at start/i }),
      expected: true,
    });
  });

  test('shows the agent form (not a disabled note) when event is recurring', async () => {
    cannedFetch({ trigger: null });

    renderModal({
      event: baseEvent({
        recurrenceRule: { frequency: 'WEEKLY', interval: 1 },
      }),
    });

    const triggerHeader = await screen.findByRole('button', { name: /Agent trigger/i });
    await userEvent.click(triggerHeader);

    assert({
      given: 'a recurring drive event with the Agent trigger disclosure expanded',
      should: 'show the "Run agent at event start" toggle (not a disabled note)',
      actual: !!screen.queryByText(/Run agent at event start/i),
      expected: true,
    });

    assert({
      given: 'a recurring drive event with the Agent trigger disclosure expanded',
      should: 'not show the old "can\'t have agent triggers" disabled message',
      actual: screen.queryByText(/Recurring events can.+t have agent triggers/i),
      expected: null,
    });
  });

  test('Advanced section is collapsed by default and hides Linked page until expanded', async () => {
    cannedFetch({ trigger: null });

    renderModal({ event: null });

    const advancedTrigger = await screen.findByRole('button', { name: /Advanced/i });

    assert({
      given: 'a drive event modal',
      should: 'collapse the Advanced section by default so casual users see only normal calendar fields',
      actual: !!advancedTrigger,
      expected: true,
    });

    // Linked page label should not be visible while collapsed.
    assert({
      given: 'a collapsed Advanced section',
      should: 'not surface the Linked page label',
      actual: screen.queryByText(/^Linked page$/i),
      expected: null,
    });
  });

  test('saving with agent enabled forwards a complete agentTrigger payload to onSave', async () => {
    const onSave = vi.fn<(data: unknown) => Promise<void>>(async () => undefined);
    renderModal({ event: baseEvent(), onSave });

    const header = await screen.findByRole('button', { name: /Triage Bot at start/i });
    await userEvent.click(header);

    await screen.findByDisplayValue('remote-prompt');

    await userEvent.click(screen.getByRole('button', { name: /^Update$/i }));

    const payload = await firstSavePayload(onSave);

    assert({
      given: 'an event with an existing trigger and the user clicks Update without changing anything',
      should: 'call onSave with an agentTrigger object that mirrors the existing trigger (idempotent upsert)',
      actual: payload.agentTrigger,
      expected: {
        agentPageId: 'agent-1',
        prompt: 'remote-prompt',
        instructionPageId: null,
        contextPageIds: [],
      },
    });
  });

  test('saving with toggle off + existing trigger forwards agentTrigger=null to onSave', async () => {
    const onSave = vi.fn<(data: unknown) => Promise<void>>(async () => undefined);
    renderModal({ event: baseEvent(), onSave });

    const header = await screen.findByRole('button', { name: /Triage Bot at start/i });
    await userEvent.click(header);

    // Wait for the form to render then flip the enable toggle off
    const toggle = await screen.findByRole('switch', { name: /Run agent at event start/i });
    await userEvent.click(toggle);

    await userEvent.click(screen.getByRole('button', { name: /^Update$/i }));

    const payload = await firstSavePayload(onSave);

    assert({
      given: 'an existing trigger with the toggle flipped off',
      should: 'call onSave with agentTrigger=null so the API removes the trigger',
      actual: payload.agentTrigger,
      expected: null,
    });
  });

  test('a recurring event with an existing trigger row hydrates and saves the trigger', async () => {
    // Recurring events now fully support agent triggers. When the modal opens
    // for a recurring event that has a trigger, it should hydrate the form and
    // allow saving the trigger payload unchanged (idempotent upsert).
    const onSave = vi.fn<(data: unknown) => Promise<void>>(async () => undefined);

    renderModal({
      event: baseEvent({
        recurrenceRule: { frequency: 'WEEKLY', interval: 1 },
      }),
      onSave,
    });

    // Disclosure header should read the agent name (trigger is hydrated from the canned fetch).
    await screen.findByRole('button', { name: /Triage Bot at start/i });

    await userEvent.click(screen.getByRole('button', { name: /^Update$/i }));

    const payload = await firstSavePayload(onSave);

    assert({
      given: 'a recurring event with an existing trigger row',
      should: 'hydrate and forward the trigger payload to onSave (not undefined/null)',
      actual: payload.agentTrigger,
      expected: {
        agentPageId: 'agent-1',
        prompt: 'remote-prompt',
        instructionPageId: null,
        contextPageIds: [],
      },
    });
  });

  test('saving on a personal event omits agentTrigger entirely', async () => {
    const onSave = vi.fn<(data: unknown) => Promise<void>>(async () => undefined);
    renderModal({ context: 'user', driveId: undefined, event: null, onSave });

    // Title is required. The title is setup here, not the behaviour under test, so it goes in as one
    // paste: still a real focus + input event through user-event, but one React commit of this
    // ~1.2k-line modal instead of ten. Typing it key by key cost ~0.4s idle and ~2s under coverage
    // on a saturated runner, which pushed this test past the 5s timeout on CI.
    const titleInput = await screen.findByLabelText(/Title/i);
    await userEvent.click(titleInput);
    await userEvent.paste('Solo lunch');
    assert({
      given: 'the title pasted into the focused title input',
      should: 'hold the full title before Create is clicked',
      actual: (titleInput as HTMLInputElement).value,
      expected: 'Solo lunch',
    });

    await userEvent.click(screen.getByRole('button', { name: /^Create$/i }));

    const payload = await firstSavePayload(onSave);

    assert({
      given: 'a personal calendar create flow',
      should: 'omit agentTrigger from the onSave payload (undefined, not null)',
      actual: payload.agentTrigger,
      expected: undefined,
    });
  });

  test('preserves in-flight prompt text across a remote refetch (editing-store contract)', async () => {
    renderModal({ event: baseEvent() });

    // Disclosure auto-expands when there's an existing trigger? No — it stays collapsed
    // by design. Open it.
    const header = await screen.findByRole('button', { name: /Agent trigger/i });
    await userEvent.click(header);

    const promptInput = (await waitFor(() =>
      screen.getByDisplayValue('remote-prompt'),
    )) as HTMLTextAreaElement;

    await userEvent.clear(promptInput);
    // `delay: null` skips the macrotask wait user-event inserts between keystrokes: the text still
    // arrives key by key through the same input events and React commits, it just stops yielding to
    // the event loop sixteen times, which is what made this test cost seconds under CI contention.
    await userEvent.type(promptInput, 'typed', { delay: null });

    assert({
      given: 'the user has typed into the prompt textarea while the modal is open',
      should: 'show the typed text (sanity check before refetch)',
      actual: promptInput.value,
      expected: 'typed',
    });

    // The remote copy CHANGES, so a refetch that were not paused by the editing-store registration
    // would hydrate the form with it and clobber the typed text; an identical payload would not.
    cannedFetch({ trigger: { ...remoteTrigger(), prompt: 'remote-prompt-edited-elsewhere' } });
    await act(async () => {
      await scopedMutate?.(TRIGGER_URL);
      await new Promise((r) => setTimeout(r, 50));
    });

    assert({
      given: 'a remote calendar broadcast arrives while the modal is open with unsaved prompt text',
      should: 'preserve the in-progress prompt rather than clobbering it with the refetched value',
      actual: promptInput.value,
      expected: 'typed',
    });
  });
});

const attendeeFixture = (overrides: Partial<CalendarEventAttendee> = {}): CalendarEventAttendee => ({
  id: 'att-1',
  eventId: EVENT_ID,
  userId: 'user-2',
  status: 'PENDING',
  responseNote: null,
  isOrganizer: false,
  isOptional: false,
  invitedAt: '2026-05-04T00:00:00Z',
  respondedAt: null,
  user: { id: 'user-2', name: 'Attendee', image: null },
  ...overrides,
});

const mockUseAuthStore = (userId: string) => {
  vi.spyOn(authStoreModule, 'useAuthStore').mockImplementation((selector: unknown) => {
    const state = { user: { id: userId } };
    return typeof selector === 'function' ? (selector as (s: typeof state) => unknown)(state) : state;
  });
};

describe('EventModal — RSVP section', () => {

  beforeEach(() => {
    vi.clearAllMocks();
    useEditingStore.getState().clearAllSessions();
    mockUseAuthStore('user-2');
    cannedFetch({ trigger: null });
  });

  const renderWithRsvp = (
    attendees: CalendarEvent['attendees'],
    onRsvp = vi.fn<(status: string) => Promise<void>>(async () => undefined),
  ) =>
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <EventModal
          isOpen
          onClose={() => {}}
          event={baseEvent({ attendees })}
          defaultValues={null}
          onSave={async () => undefined}
          onRsvp={onRsvp}
          driveId={DRIVE_ID}
          context="drive"
        />
      </SWRConfig>,
    );

  test('shows RSVP section when current user is a non-organizer attendee', async () => {
    renderWithRsvp([attendeeFixture({ userId: 'user-2', isOrganizer: false })]);

    const section = await screen.findByText('Your RSVP');

    assert({
      given: 'an event where the current user is a non-organizer attendee',
      should: 'render the RSVP section',
      actual: !!section,
      expected: true,
    });

    assert({
      given: 'the RSVP section is visible',
      should: 'render Accept, Maybe, and Decline buttons',
      actual: [
        !!screen.queryByRole('button', { name: /Accept/i }),
        !!screen.queryByRole('button', { name: /Maybe/i }),
        !!screen.queryByRole('button', { name: /Decline/i }),
      ],
      expected: [true, true, true],
    });
  });

  test('hides RSVP section when current user is the organizer', async () => {
    mockUseAuthStore('user-1');
    renderWithRsvp([attendeeFixture({ userId: 'user-1', isOrganizer: true })]);

    await screen.findByText('Edit Event');

    assert({
      given: 'an event where the current user is the organizer',
      should: 'not render the RSVP section',
      actual: screen.queryByText('Your RSVP'),
      expected: null,
    });
  });

  test('hides RSVP section when user is not an attendee', async () => {
    renderWithRsvp([]);

    await screen.findByText('Edit Event');

    assert({
      given: 'an event where the current user is not an attendee',
      should: 'not render the RSVP section',
      actual: screen.queryByText('Your RSVP'),
      expected: null,
    });
  });

  test('clicking Accept calls onRsvp with ACCEPTED', async () => {
    const onRsvp = vi.fn<(status: string) => Promise<void>>(async () => undefined);
    renderWithRsvp([attendeeFixture({ userId: 'user-2', status: 'PENDING' })], onRsvp);

    await userEvent.click(await screen.findByRole('button', { name: /Accept/i }));

    assert({
      given: 'clicking the Accept button',
      should: 'call onRsvp with ACCEPTED',
      actual: onRsvp.mock.calls[0]?.[0],
      expected: 'ACCEPTED',
    });
  });

  test('clicking Maybe calls onRsvp with TENTATIVE', async () => {
    const onRsvp = vi.fn<(status: string) => Promise<void>>(async () => undefined);
    renderWithRsvp([attendeeFixture({ userId: 'user-2', status: 'PENDING' })], onRsvp);

    await userEvent.click(await screen.findByRole('button', { name: /Maybe/i }));

    assert({
      given: 'clicking the Maybe button',
      should: 'call onRsvp with TENTATIVE',
      actual: onRsvp.mock.calls[0]?.[0],
      expected: 'TENTATIVE',
    });
  });

  test('clicking Decline calls onRsvp with DECLINED', async () => {
    const onRsvp = vi.fn<(status: string) => Promise<void>>(async () => undefined);
    renderWithRsvp([attendeeFixture({ userId: 'user-2', status: 'PENDING' })], onRsvp);

    await userEvent.click(await screen.findByRole('button', { name: /Decline/i }));

    assert({
      given: 'clicking the Decline button',
      should: 'call onRsvp with DECLINED',
      actual: onRsvp.mock.calls[0]?.[0],
      expected: 'DECLINED',
    });
  });

  test('shows success toast after RSVP update', async () => {
    const { toast } = await import('sonner');
    const onRsvp = vi.fn<(status: string) => Promise<void>>(async () => undefined);
    renderWithRsvp([attendeeFixture({ userId: 'user-2' })], onRsvp);

    await userEvent.click(await screen.findByRole('button', { name: /Accept/i }));

    await waitFor(() => {
      assert({
        given: 'a successful RSVP update',
        should: 'show a success toast',
        actual: vi.mocked(toast.success).mock.calls.some((c) => String(c[0]).includes('RSVP')),
        expected: true,
      });
    });
  });

  test('shows error toast when onRsvp throws', async () => {
    const { toast } = await import('sonner');
    const onRsvp = vi.fn<(status: string) => Promise<void>>(async () => {
      throw new Error('network error');
    });
    renderWithRsvp([attendeeFixture({ userId: 'user-2' })], onRsvp);

    await userEvent.click(await screen.findByRole('button', { name: /Accept/i }));

    await waitFor(() => {
      assert({
        given: 'onRsvp throws an error',
        should: 'show an error toast',
        actual: vi.mocked(toast.error).mock.calls.some((c) => String(c[0]).includes('RSVP')),
        expected: true,
      });
    });
  });
});

describe('EventModal — agent marker on attendees (Agent Signup 2c)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useEditingStore.getState().clearAllSessions();
    mockUseAuthStore('user-1');
    cannedFetch({ trigger: null });
  });

  test('marks an AI agent account attendee and not a human one', async () => {
    renderModal({
      event: baseEvent({
        attendees: [
          attendeeFixture({ id: 'att-h', userId: 'user-h', user: { id: 'user-h', name: 'Ada', image: null, accountType: 'human' } }),
          attendeeFixture({ id: 'att-a', userId: 'user-a', user: { id: 'user-a', name: 'Helper', image: null, accountType: 'agent' } }),
        ],
      }),
    });

    const agentName = await screen.findByText('Helper');
    const markers = screen.getAllByLabelText('AI agent account');
    assert({
      given: 'a human and an agent-account attendee',
      should: 'render exactly one agent marker, beside the agent account',
      actual: [markers.length, agentName.parentElement?.contains(markers[0]), screen.getByText('Ada').parentElement?.querySelector('[aria-label="AI agent account"]') ?? null],
      expected: [1, true, null],
    });
  });
});

describe('EventModal — who the trigger runs as after saving', () => {
  const NOTICE = 'After you save, this will run as you, with your access and sign-ins.';
  const shownAfter = async (runsAsSomeoneElse: boolean) => {
    vi.clearAllMocks();
    useEditingStore.getState().clearAllSessions();
    cannedFetch({ trigger: { ...remoteTrigger(), runsAsSomeoneElse } });
    const { unmount } = renderModal({ event: baseEvent() });
    await userEvent.click(await screen.findByRole('button', { name: /Agent trigger\s*Triage Bot at start/i }));
    const prompt = await waitFor(() => screen.getByDisplayValue('remote-prompt'));
    await userEvent.type(screen.getByDisplayValue('Standup'), ' moved');
    const shown = [screen.queryByText(NOTICE) !== null];
    await userEvent.type(prompt, ' more');
    shown.push(screen.queryByText(NOTICE) !== null);
    unmount();
    return shown;
  };

  test('shown only when the edit would move it', async () => {
    assert({
      given: 'a trigger that runs as someone else: a new event title, then a new prompt',
      should: 'show the line for the prompt only',
      actual: await shownAfter(true),
      expected: [false, true],
    });
    assert({
      given: 'a trigger that already runs as the person editing',
      should: 'never show the line',
      actual: await shownAfter(false),
      expected: [false, false],
    });
  });
});
