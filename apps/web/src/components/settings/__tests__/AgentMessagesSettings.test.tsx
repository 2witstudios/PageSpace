import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const mocks = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  patch: vi.fn(),
  put: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: mocks.fetchWithAuth, patch: mocks.patch, put: mocks.put }));
vi.mock('sonner', () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock('@/lib/timezone/browser-timezone-sync', () => ({ browserTimezone: () => 'Asia/Tokyo' }));

import { AgentMessagesSettings, type AgentMessageSettingsView } from '../AgentMessagesSettings';

const defaults: AgentMessageSettingsView = {
  preferences: { agentMessagesEnabled: true, quietHoursEnabled: true, quietHoursStart: '22:00', quietHoursEnd: '08:00', dailyCap: 5 },
  timezone: 'Europe/London',
  timezoneSource: 'browser',
};

function serve(settings: AgentMessageSettingsView) {
  mocks.fetchWithAuth.mockResolvedValue(new Response(JSON.stringify(settings), { status: 200 }));
}

const renderCard = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <AgentMessagesSettings />
    </SWRConfig>,
  );

describe('AgentMessagesSettings (SLP-2.4 Settings → Notifications → Agent messages)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    serve(defaults);
  });

  it('given saved settings, should show the switch, quiet hours, the daily limit and the timezone', async () => {
    renderCard();

    const enabled = await screen.findByRole('switch', { name: /notify me when an agent messages me/i });
    expect(enabled).toHaveAttribute('data-state', 'checked');
    expect(screen.getByLabelText('From')).toHaveValue('22:00');
    expect(screen.getByLabelText('Until')).toHaveValue('08:00');
    expect(screen.getByLabelText('Daily limit')).toHaveValue(5);
    expect(screen.getByText(/Detected from your browser/)).toBeInTheDocument();
    expect(screen.getByText('in Europe/London')).toBeInTheDocument();
  });

  it('given the switch is turned off, should save agentMessagesEnabled false through the settings route', async () => {
    mocks.patch.mockResolvedValue({ ...defaults, preferences: { ...defaults.preferences, agentMessagesEnabled: false } });
    renderCard();

    fireEvent.click(await screen.findByRole('switch', { name: /notify me when an agent messages me/i }));

    await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith('/api/settings/agent-messages', { agentMessagesEnabled: false }));
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Agent messages turned off');
  });

  it('given new quiet hours, should save each time on blur', async () => {
    mocks.patch.mockImplementation(async (_url: string, body: object) => ({ ...defaults, preferences: { ...defaults.preferences, ...body } }));
    renderCard();

    const start = await screen.findByLabelText('From');
    fireEvent.change(start, { target: { value: '21:30' } });
    fireEvent.blur(start);
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith('/api/settings/agent-messages', { quietHoursStart: '21:30' }));
  });

  it('given a daily limit in range, should save it; out of range, should refuse without saving', async () => {
    mocks.patch.mockImplementation(async (_url: string, body: object) => ({ ...defaults, preferences: { ...defaults.preferences, ...body } }));
    renderCard();

    const cap = await screen.findByLabelText('Daily limit');
    fireEvent.change(cap, { target: { value: '12' } });
    fireEvent.blur(cap);
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith('/api/settings/agent-messages', { dailyCap: 12 }));

    mocks.patch.mockClear();
    fireEvent.change(cap, { target: { value: '25' } });
    fireEvent.blur(cap);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Choose a daily limit from 1 to 20'));
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it("given the browser is in another timezone, should offer to follow it and save it as the browser's", async () => {
    mocks.put.mockResolvedValue({ timezone: 'Asia/Tokyo', timezoneSource: 'browser', updated: true });
    renderCard();

    fireEvent.click(await screen.findByRole('button', { name: /use my browser's timezone \(Asia\/Tokyo\)/i }));

    await waitFor(() => expect(mocks.put).toHaveBeenCalledWith('/api/settings/timezone', { timezone: 'Asia/Tokyo', mode: 'browser' }));
  });

  it('given a timezone picked from the list, should save it as set by hand', async () => {
    mocks.put.mockResolvedValue({ timezone: 'Asia/Tokyo', timezoneSource: 'manual', updated: true });
    renderCard();
    fireEvent.change(await screen.findByLabelText('Timezone'), { target: { value: 'Asia/Tokyo' } });
    await waitFor(() => expect(mocks.put).toHaveBeenCalledWith('/api/settings/timezone', { timezone: 'Asia/Tokyo', mode: 'manual' }));
  });

  it('given no saved timezone, should say UTC is used until one is saved', async () => {
    serve({ ...defaults, timezone: null, timezoneSource: null });
    renderCard();
    expect(await screen.findByText('in Not set yet (using UTC)')).toBeInTheDocument();
  });
});
