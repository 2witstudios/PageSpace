// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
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

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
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
    }, expect.any(AbortSignal));
    expect(mocks.post).toHaveBeenCalledWith('/api/env-bridge/desktop-pairing', {
      action: 'issue', driveId: 'project-drive', stepUpToken: 'step-up-grant',
    }, { signal: expect.any(AbortSignal) });
  });

  test('guides a user with no passkey to account settings without issuing a pairing request', async () => {
    mocks.confirm.mockRejectedValue(new Error('no_passkey'));
    renderPage();

    await screen.findByRole('option', { name: 'Project' });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm with a passkey' }));

    expect((await screen.findByRole('link', { name: 'Open account settings' })).getAttribute('href')).toBe('/settings/account');
    expect(mocks.post).not.toHaveBeenCalled();
  });

  test('times out a stalled passkey attempt and ignores a late verification', async () => {
    const stalled = Promise.withResolvers<string>();
    mocks.confirm.mockReturnValueOnce(stalled.promise);
    renderPage();
    await screen.findByRole('option', { name: 'Project' });
    vi.useFakeTimers();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm with a passkey' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Verifying passkey…' }).disabled).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(90_000));
    expect(screen.getByRole('alert').textContent).toContain('Passkey verification timed out');
    const signal = mocks.confirm.mock.calls[0][1] as AbortSignal;
    expect(signal.aborted).toBe(true);
    await act(async () => stalled.resolve('late-test-grant'));
    expect(mocks.post).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm with a passkey' }).disabled).toBe(false);
  });

  test('offers retry help after an ambiguous WebAuthn rejection', async () => {
    const privacySpec = 'https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client';
    mocks.confirm.mockRejectedValueOnce(Object.assign(
      new Error(`The operation either timed out or was not allowed. See: ${privacySpec}`), { name: 'NotAllowedError' },
    ));
    renderPage();
    await screen.findByRole('option', { name: 'Project' });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm with a passkey' }));

    const alert = await screen.findByRole('alert');
    expect(document.body.textContent).not.toContain(privacySpec);
    expect(alert.textContent).toContain('Try again from the browser or device where you saved it');
    expect(screen.getByRole('link', { name: 'Open account settings' }).getAttribute('href')).toBe('/settings/account');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm with a passkey' }).disabled).toBe(false);
    expect(mocks.post).not.toHaveBeenCalled();
  });

  test('times out a stalled issue request and can pair with a fresh verification', async () => {
    const stalled = Promise.withResolvers<{ requestId: string }>();
    mocks.confirm.mockResolvedValue('step-up-grant');
    mocks.post.mockReturnValueOnce(stalled.promise).mockResolvedValueOnce({ requestId: 'b'.repeat(43) });
    renderPage();
    await screen.findByRole('option', { name: 'Project' });
    vi.useFakeTimers();

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Confirm with a passkey' })));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Creating pairing request…' }).disabled).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByRole('alert').textContent).toContain('Creating the Desktop pairing request timed out');
    const { signal } = mocks.post.mock.calls[0][2] as { signal: AbortSignal };
    expect(signal.aborted).toBe(true);

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Confirm with a passkey' })));
    await act(async () => stalled.resolve({ requestId: 'a'.repeat(43) }));
    expect(screen.getByRole('link', { name: 'Open PageSpace Desktop' }).getAttribute('href'))
      .toBe(`pagespace://connect-computer?request=${'b'.repeat(43)}`);
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
  });

  test('directs an older Desktop client to update or use the CLI', async () => {
    vi.stubGlobal('electron', { platform: 'darwin' });
    renderPage();

    expect((await screen.findByRole('alert')).textContent).toContain('This version of PageSpace Desktop cannot pair');
    expect(screen.getByRole('link', { name: 'Advanced setup with the PageSpace CLI' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Confirm with a passkey' })).toBeNull();
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  test.each([
    { platform: 'linux' },
    { platform: 'darwin', appVariant: 'coder' },
  ])('offers the CLI before a local handoff on $platform $appVariant', async (client) => {
    const openSetup = vi.fn();
    vi.stubGlobal('electron', { ...client, localBridge: { openSetup } });
    renderPage();

    expect((await screen.findByRole('alert')).textContent).toContain('requires PageSpace Desktop on Windows or macOS 15.4 or later');
    expect(screen.queryByRole('button', { name: 'Open in system browser' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Confirm with a passkey' })).toBeNull();
    expect(openSetup).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  test.each(['darwin', 'win32'])('offers a browser address and retry when opening the system browser stalls on %s', async (platform) => {
    const openSetup = vi.fn(() => new Promise<boolean>(() => {}));
    vi.stubGlobal('electron', { platform, localBridge: { openSetup } });
    renderPage();
    await screen.findByRole('option', { name: 'Project' });
    vi.useFakeTimers();

    fireEvent.click(screen.getByRole('button', { name: 'Open in system browser' }));
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(screen.getByRole('alert').textContent).toContain('Try again or copy the pairing page address');
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Pairing page address for your system browser' }).value)
      .toBe(`${window.location.origin}/settings/local-envs/connect?drive=project-drive`);

    openSetup.mockResolvedValueOnce(true);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open in system browser' })));
    expect(screen.getByRole('status').textContent).toContain('Continue pairing in your browser');
    expect(openSetup).toHaveBeenLastCalledWith('project-drive');
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  test('reviews a device code with a risk explanation and binds Allow to the code with a passkey', async () => {
    const userCode = 'ABCD-EFGH';
    window.history.replaceState(null, '', `/settings/local-envs/connect/${userCode}`);
    mocks.confirm.mockResolvedValue('step-up-grant');
    mocks.post.mockResolvedValueOnce({ machineName: 'My Mac', driveId: 'project-drive', driveName: 'Project' })
      .mockResolvedValueOnce({ status: 'approved' });
    renderPage();

    expect(await screen.findByText(/those actions run with your user account/)).toBeDefined();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Allow with a passkey' }));

    expect((await screen.findByRole('status')).textContent).toContain('Pairing approved');
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ userCode, driveId: 'project-drive' }), expect.any(AbortSignal));
    expect(mocks.post).toHaveBeenLastCalledWith('/api/env-bridge/desktop-pairing', {
      action: 'approve', userCode, stepUpToken: 'step-up-grant',
    }, { signal: expect.any(AbortSignal) });
    expect(screen.queryByRole('link', { name: 'Open PageSpace Desktop' })).toBeNull();
  });
});
