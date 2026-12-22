// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn(), patch: vi.fn(), put: vi.fn() }));

import { fetchWithAuth, patch, put } from '@/imago/retained/lib/auth/auth-fetch';
import { AgentMessagesSection, type AgentMessageSettingsView } from './AgentMessagesSection';

const settings: AgentMessageSettingsView = {
  preferences: { agentMessagesEnabled: true, quietHoursEnabled: true, quietHoursStart: '22:00', quietHoursEnd: '08:00', dailyCap: 5 },
  timezone: 'Mars/Unknown_Zone',
  timezoneSource: 'manual',
};

const renderSection = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <AgentMessagesSection />
    </SWRConfig>,
  );

describe('AgentMessagesSection (SLP-2.4, Imago account › notifications)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchWithAuth).mockResolvedValue({ ok: true, json: async () => settings } as unknown as Response);
    vi.mocked(patch).mockImplementation(async (_url: string, body?: unknown) => ({ ...settings, preferences: { ...settings.preferences, ...(body as object) } }));
    vi.mocked(put).mockResolvedValue({});
  });

  afterEach(() => cleanup());

  test('shows the switch, quiet hours, daily limit and where the timezone came from', async () => {
    renderSection();
    expect(await screen.findByRole('switch', { name: 'Notify me when an agent messages me' })).toBeTruthy();
    expect((screen.getByLabelText('Quiet hours from') as HTMLInputElement).value).toBe('22:00');
    expect((screen.getByLabelText('Quiet hours until') as HTMLInputElement).value).toBe('08:00');
    expect((screen.getByLabelText('Daily limit') as HTMLInputElement).value).toBe('5');
    expect(screen.getByText(/Set by you/)).toBeTruthy();
  });

  test('saves the on/off switch, quiet hours and the daily limit through the settings route', async () => {
    renderSection();
    fireEvent.click(await screen.findByRole('switch', { name: 'Notify me when an agent messages me' }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/settings/agent-messages', { agentMessagesEnabled: false }));

    vi.mocked(patch).mockClear();
    const cap = await screen.findByLabelText('Daily limit');
    fireEvent.change(cap, { target: { value: '3' } });
    fireEvent.blur(cap);
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/settings/agent-messages', { dailyCap: 3 }));
  });

  test('picking a timezone saves it as set by hand', async () => {
    renderSection();
    const picker = (await screen.findByLabelText('Timezone')) as HTMLSelectElement;
    fireEvent.change(picker, { target: { value: 'Asia/Tokyo' } });
    await waitFor(() => expect(put).toHaveBeenCalledWith('/api/settings/timezone', { timezone: 'Asia/Tokyo', mode: 'manual' }));
  });

  test("offers to follow the browser's timezone when the saved one was set by hand", async () => {
    renderSection();
    const follow = await screen.findByRole('button', { name: /^Use / });
    fireEvent.click(follow);
    await waitFor(() => expect(put).toHaveBeenCalledWith('/api/settings/timezone', expect.objectContaining({ mode: 'browser' })));
  });
});
