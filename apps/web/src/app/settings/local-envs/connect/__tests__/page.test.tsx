// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import ConnectComputerPage from '../page';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  post: vi.fn(),
  state: {
    drives: [
      { id: 'project-drive', name: 'Project', isTrashed: false, isOwned: true },
      { id: 'other-drive', name: 'Other drive', isTrashed: false, isOwned: false, role: 'MEMBER' },
    ],
    fetchDrives: vi.fn(),
  },
}));

vi.mock('@/hooks/useDrive', () => ({
  useDriveStore: (selector: (value: typeof mocks.state) => unknown) => selector(mocks.state),
}));
vi.mock('@/lib/auth/step-up-ceremony', () => ({ runWebauthnStepUp: mocks.confirm }));
vi.mock('@/lib/auth/auth-fetch', () => ({ post: mocks.post }));

beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState(null, '', '/settings/local-envs/connect?drive=project-drive');
});

describe('Connect this computer', () => {
  test('confirms the selected drive with a passkey and hands Desktop only the request identifier', async () => {
    const requestId = 'a'.repeat(43);
    mocks.confirm.mockResolvedValue('step-up-grant');
    mocks.post.mockResolvedValue({ requestId });
    render(<ConnectComputerPage />);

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
    render(<ConnectComputerPage />);

    fireEvent.click(screen.getByRole('button', { name: 'Confirm with a passkey' }));

    expect((await screen.findByRole('link', { name: 'Open account settings' })).getAttribute('href')).toBe('/settings/account');
    expect(mocks.post).not.toHaveBeenCalled();
  });
});
