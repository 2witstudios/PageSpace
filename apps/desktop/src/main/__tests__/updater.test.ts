import { beforeEach, describe, expect, test, vi } from 'vitest';

type Executor = { cachedSession: unknown };
const deps = vi.hoisted(() => ({
  updater: { httpExecutor: { cachedSession: 'the broken session' } as { cachedSession: unknown } | null, checkForUpdates: vi.fn(), on: vi.fn() },
  fromPartition: vi.fn(), message: vi.fn(),
}));
vi.mock('electron', () => ({
  dialog: { showMessageBox: deps.message }, session: { fromPartition: deps.fromPartition }, shell: { openExternal: vi.fn() },
}));
vi.mock('electron-updater', () => ({ default: { autoUpdater: deps.updater } }));
vi.mock('../local-bridge', () => ({ prepareLocalBridgeQuit: vi.fn() }));
vi.mock('../tray', () => ({ destroyTray: vi.fn() }));

// electron-updater's GitHub provider wraps the network error in a longer message.
const broken = () => new Error('Unable to find latest version on GitHub: Error: net::ERR_FAILED at SimpleURLLoaderWrapper');
const upToDate = { isUpdateAvailable: false, updateInfo: { version: '1.0.0' } };
const shown = () => deps.message.mock.calls.map(([options]) => options as { title: string; detail?: string });

describe('an update check after the network process was replaced', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    deps.updater.httpExecutor = { cachedSession: 'the broken session' };
    deps.fromPartition.mockImplementation((name: string) => ({ name }));
    deps.message.mockResolvedValue({ response: 0 });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  test('gets a new session and is made again, without a word to the person', async () => {
    const used: unknown[] = [];
    deps.updater.checkForUpdates.mockImplementation(async () => {
      used.push((deps.updater.httpExecutor as Executor).cachedSession);
      if (used.length === 1) throw broken();
      return upToDate;
    });
    (await import('../updater')).checkForUpdates();
    await vi.waitFor(() => expect(shown().map(({ title }) => title)).toEqual(['No Updates']));
    expect(used).toEqual(['the broken session', { name: 'electron-updater-1' }]);
    // In memory only, like the session it replaces.
    expect(deps.fromPartition).toHaveBeenCalledWith('electron-updater-1', { cache: false });
  });

  test('a later failure gets yet another session: the same name would be the same broken one', async () => {
    const { checkForUpdates } = await import('../updater');
    for (const count of [1, 2]) {
      deps.updater.checkForUpdates.mockRejectedValueOnce(broken()).mockResolvedValueOnce(upToDate);
      checkForUpdates();
      await vi.waitFor(() => expect(deps.message).toHaveBeenCalledTimes(count));
    }
    expect(deps.fromPartition.mock.calls.map(([name]) => name)).toEqual(['electron-updater-1', 'electron-updater-2']);
  });

  test('that still fails is tried once only, and says to quit and reopen the app', async () => {
    deps.updater.checkForUpdates.mockImplementation(async () => { throw broken(); });
    (await import('../updater')).checkForUpdates();
    await vi.waitFor(() => expect(deps.message).toHaveBeenCalledOnce());
    expect(deps.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(shown()[0].detail).toMatch(/Quit .* open it again/);
  });

  test('any other failure is reported as it is, with no new session', async () => {
    deps.updater.checkForUpdates.mockRejectedValue(new Error('net::ERR_INTERNET_DISCONNECTED'));
    (await import('../updater')).checkForUpdates();
    await vi.waitFor(() => expect(deps.message).toHaveBeenCalledOnce());
    expect(deps.updater.checkForUpdates).toHaveBeenCalledOnce();
    expect(deps.fromPartition).not.toHaveBeenCalled();
    expect(shown()[0].detail).toBe('net::ERR_INTERNET_DISCONNECTED');
  });
});
