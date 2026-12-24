// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ComputerPairingSettings } from './computer-pairing-settings';

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  fetchJSON: vi.fn(),
}));

vi.mock('@/lib/auth/auth-fetch', () => ({ fetchJSON: mocks.fetchJSON, post: mocks.post }));

function renderPage() {
  return render(<SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}><ComputerPairingSettings /></SWRConfig>);
}

beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState(null, '', '/account/local-envs/connect?drive=project-drive');
  mocks.fetchJSON.mockResolvedValue([
    { id: 'project-drive', name: 'Project', isTrashed: false, isOwned: true },
    { id: 'other-drive', name: 'Other drive', isTrashed: false, isOwned: false, role: 'MEMBER' },
  ]);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * LEN-5 — a device code plus a signed-in owner pairs a computer. Nothing on
 * this page runs a passkey ceremony; an owner with none registered completes
 * both directions, and no button or sentence mentions one.
 */
describe('Connect this computer', () => {
  test('shows failed drive loading and retries', async () => {
    mocks.fetchJSON.mockRejectedValueOnce(new Error('offline'));
    renderPage();

    expect((await screen.findByRole('alert')).textContent).toContain('Could not load your drives.');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Create pairing request' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await screen.findByRole('option', { name: 'Project' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('LEN-5: issues the request for the selected drive on the signed-in session alone — no step-up token — and hands Desktop only the request identifier', async () => {
    const requestId = 'a'.repeat(43);
    mocks.post.mockResolvedValue({ requestId });
    renderPage();

    await screen.findByRole('option', { name: 'Project' });
    expect(screen.queryByRole('option', { name: 'Other drive' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Create pairing request' }));

    const handoff = await screen.findByRole('link', { name: 'Open PageSpace Desktop' });
    expect(handoff.getAttribute('href')).toBe(`pagespace://connect-computer?request=${requestId}`);
    expect(mocks.post).toHaveBeenCalledTimes(1);
    const [path, body] = mocks.post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('/api/env-bridge/desktop-pairing');
    expect(body).toEqual({ action: 'issue', driveId: 'project-drive' });
  });

  test('LEN-5: no button or sentence on the page mentions a passkey', async () => {
    renderPage();
    await screen.findByRole('option', { name: 'Project' });
    expect(document.body.textContent).not.toMatch(/passkey|authenticator|Touch ID|Windows Hello/i);
    expect(screen.queryByRole('link', { name: 'Open account settings' })).toBeNull();
  });

  test('times out a stalled issue request, aborts it, and can pair on a retry', async () => {
    const stalled = Promise.withResolvers<{ requestId: string }>();
    mocks.post.mockReturnValueOnce(stalled.promise).mockResolvedValueOnce({ requestId: 'b'.repeat(43) });
    renderPage();
    await screen.findByRole('option', { name: 'Project' });
    vi.useFakeTimers();

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create pairing request' })));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Creating pairing request…' }).disabled).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByRole('alert').textContent).toContain('Creating the Desktop pairing request timed out');
    const { signal } = mocks.post.mock.calls[0][2] as { signal: AbortSignal };
    expect(signal.aborted).toBe(true);

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create pairing request' })));
    await act(async () => stalled.resolve({ requestId: 'a'.repeat(43) }));
    expect(screen.getByRole('link', { name: 'Open PageSpace Desktop' }).getAttribute('href'))
      .toBe(`pagespace://connect-computer?request=${'b'.repeat(43)}`);
  });

  test('directs an older Desktop client to update or use the CLI', async () => {
    vi.stubGlobal('electron', { platform: 'darwin' });
    renderPage();

    expect((await screen.findByRole('alert')).textContent).toContain('This version of PageSpace Desktop cannot pair');
    expect(screen.getByRole('link', { name: 'Advanced setup with the PageSpace CLI' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Create pairing request' })).toBeNull();
    expect(mocks.post).not.toHaveBeenCalled();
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
    expect(screen.queryByRole('button', { name: 'Create pairing request' })).toBeNull();
    expect(openSetup).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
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
      .toBe(`${window.location.origin}/account/local-envs/connect?drive=project-drive`);

    openSetup.mockResolvedValueOnce(true);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open in system browser' })));
    expect(screen.getByRole('status').textContent).toContain('Continue pairing in your browser');
    expect(openSetup).toHaveBeenLastCalledWith('project-drive', 'imago');
    expect(mocks.post).not.toHaveBeenCalled();
  });

  test('LEN-5: reviews a device code naming the computer, the drive and what will be possible on it, and Allow is ONE click with no passkey', async () => {
    const userCode = 'ABCD-EFGH';
    window.history.replaceState(null, '', `/account/local-envs/connect/${userCode}`);
    mocks.post.mockResolvedValueOnce({ machineName: 'My Mac', driveId: 'project-drive', driveName: 'Project', accessLevel: 'ask_me' })
      .mockResolvedValueOnce({ status: 'approved' });
    renderPage();

    // The page names the computer, the drive, the code — and what will be possible: the level the owner chose in Desktop.
    // The names are set in their own elements, so they stand out on the page.
    expect((await screen.findAllByText('My Mac')).length).toBeGreaterThan(0);
    expect(screen.getByText('ABCD-EFGH')).toBeDefined();
    expect(document.body.textContent).toContain('This computer is requesting access to');
    expect(document.body.textContent).toContain('Project');
    expect(document.body.textContent).toContain('It will be connected at Ask me: Read and write files, and run commands or open terminals once you approve each new program.');
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDefined();
    expect(document.body.textContent).not.toMatch(/passkey/i);
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }));

    // LEN-27: Approve is not the connection — Desktop's folder pick and consent dialog still have to run,
    // and a cancel there connects nothing. The page says so instead of claiming a connection.
    const status = (await screen.findByRole('status')).textContent;
    expect(status).toContain('Approved. Finish in PageSpace Desktop: My Mac connects to Project at Ask me once you choose its folder and confirm there.');
    expect(status).toContain('If you cancel in Desktop, nothing is connected.');
    expect(status).not.toMatch(/\bis connected to\b/);
    expect(mocks.post).toHaveBeenLastCalledWith('/api/env-bridge/desktop-pairing', { action: 'approve', userCode }, { signal: expect.any(AbortSignal) });
    expect(screen.queryByRole('link', { name: 'Open PageSpace Desktop' })).toBeNull();
  });

  test('the approval page says "local environment" only when the request came from an older Desktop build that named no level', async () => {
    window.history.replaceState(null, '', '/account/local-envs/connect/ABCD-EFGH');
    mocks.post.mockResolvedValueOnce({ machineName: 'My Mac', driveId: 'project-drive', driveName: 'Project' });
    renderPage();
    expect((await screen.findAllByText('My Mac')).length).toBeGreaterThan(0);
    expect(document.body.textContent).toContain('PageSpace can read files in the folder chosen in Desktop');
    expect(document.body.textContent).not.toContain('It will be connected at');
  });
});
