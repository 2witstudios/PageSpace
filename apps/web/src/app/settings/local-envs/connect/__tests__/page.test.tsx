// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import ConnectComputerPage from '../page';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  post: vi.fn(),
  fetchJSON: vi.fn(),
}));

vi.mock('@/lib/auth/step-up-ceremony', () => ({ runWebauthnStepUp: mocks.confirm }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchJSON: mocks.fetchJSON, post: mocks.post }));

function renderPage() {
  return render(<SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}><ConnectComputerPage /></SWRConfig>);
}

beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState(null, '', '/settings/local-envs/connect?drive=project-drive');
  mocks.fetchJSON.mockResolvedValue([
    { id: 'project-drive', name: 'Project', isTrashed: false, isOwned: true },
    { id: 'other-drive', name: 'Other drive', isTrashed: false, isOwned: false, role: 'MEMBER' },
  ]);
});

describe('Connect this computer', () => {
  test('shows failed drive loading and retries', async () => {
    mocks.fetchJSON.mockRejectedValueOnce(new Error('offline'));
    renderPage();

    expect((await screen.findByRole('alert')).textContent).toContain('Could not load your drives.');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm with a passkey' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await screen.findByRole('option', { name: 'Project' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('confirms the selected drive with a passkey and hands Desktop only the request identifier', async () => {
    const requestId = 'a'.repeat(43);
    mocks.confirm.mockResolvedValue('step-up-grant');
    mocks.post.mockResolvedValue({ requestId });
    renderPage();

    await screen.findByRole('option', { name: 'Project' });
    expect(screen.queryByRole('option', { name: 'Other drive' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm with a passkey' }));

    const handoff = await screen.findByRole('link', { name: 'Open PageSpace Desktop' });
    expect(handoff.getAttribute('href')).toBe(`pagespace://connect-computer?request=${requestId}`);
    expect(mocks.confirm).toHaveBeenCalledWith({
      purpose: 'desktop-environment-pairing', driveId: 'project-drive', origin: window.location.origin,
    });
    expect(mocks.post).toHaveBeenCalledWith('/api/env-bridge/desktop-pairing', {
      action: 'issue', driveId: 'project-drive', stepUpToken: 'step-up-grant',
    });
  });

  test('guides a user with no passkey to account settings without issuing a pairing request', async () => {
    mocks.confirm.mockRejectedValue(new Error('no_passkey'));
    renderPage();

    await screen.findByRole('option', { name: 'Project' });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm with a passkey' }));

    expect((await screen.findByRole('link', { name: 'Open account settings' })).getAttribute('href')).toBe('/settings/account');
    expect(mocks.post).not.toHaveBeenCalled();
  });
});
