import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const deps = vi.hoisted(() => ({
  basePath: '', keychain: vi.fn(), consent: vi.fn(), fork: vi.fn(), message: vi.fn(), fetch: vi.fn(),
  getCookies: vi.fn(), getSession: vi.fn(), chooseFolder: vi.fn(), stopNative: vi.fn(async () => undefined),
  openExternal: vi.fn(), focus: vi.fn(), rootId: vi.fn(),
  encrypt: vi.fn(), decrypt: vi.fn(), encryptionAvailable: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { whenReady: async () => {}, getPath: () => deps.basePath, getAppPath: () => '/app', focus: deps.focus },
  dialog: { showOpenDialog: deps.chooseFolder, showMessageBox: deps.message },
  session: { defaultSession: { cookies: { get: deps.getCookies } } },
  shell: { openExternal: deps.openExternal },
  safeStorage: { isEncryptionAvailable: deps.encryptionAvailable, encryptString: deps.encrypt, decryptString: deps.decrypt },
}));
vi.mock('./../local-bridge-native', () => ({ bridgeConsent: deps.consent, bridgeKeychain: deps.keychain, localBridgeNativeExecutable: () => '/app/native-support', stopNativeBridgeTools: deps.stopNative, windowsBridgeRootId: deps.rootId }));
vi.mock('./../auth-session', () => ({ getOrLoadSession: deps.getSession }));
vi.mock('./../app-url', () => ({ getAppOrigin: () => 'https://pagespace.test' }));
vi.mock('./../state', () => ({ isQuitting: false, mainWindow: null, setIsQuitting: vi.fn() }));
vi.mock('node:child_process', () => ({ fork: deps.fork }));
vi.mock('node:os', async (importOriginal) => ({ ...await importOriginal<typeof import('node:os')>(), release: () => '24.4.0' }));

const envId = 'x'.repeat(24);
const pairing = {
  envId, enrollmentId: `dsk_${envId}`, ownerId: 'owner', account: 'owner@pagespace.test',
  driveId: 'drive', driveName: 'Project', origin: 'https://pagespace.test',
  serverKeyId: 'server', serverPublicKey: 'public-key',
  ownerApproval: { rpId: 'pagespace.test', origin: 'https://pagespace.test', credentials: [{ credentialId: 'id', publicKeyCose: 'public-key' }] },
};
const originalPlatform = process.platform;
const requestId = 'a'.repeat(43);

async function loadBridge() {
  return import('../local-bridge');
}

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubGlobal('fetch', deps.fetch);
  // Exercise desktop enrollment in CI without invoking native storage or UI.
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  deps.basePath = await mkdtemp(join(tmpdir(), 'pagespace-desktop-bridge-'));
  deps.chooseFolder.mockResolvedValue({ canceled: false, filePaths: [deps.basePath] });
  deps.consent.mockResolvedValue(JSON.stringify({ write: false, execute: false, terminal: false }));
  deps.message.mockResolvedValue({ response: 0 });
  deps.getCookies.mockResolvedValue([{ value: 'host-session', hostOnly: true, httpOnly: true }]);
  deps.getSession.mockResolvedValue({ origin: 'https://pagespace.test', sessionToken: 'host-session' });
});

afterEach(async () => {
  await (await loadBridge()).withLocalBridgesStopped(() => undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  await rm(deps.basePath, { recursive: true, force: true });
});

describe('Desktop bridge enrollment', () => {
  test.each(['darwin', 'win32'])('reopens the same Imago code and starts native pairing on %s', async (platform) => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    vi.useFakeTimers();
    deps.openExternal.mockResolvedValue(undefined);
    deps.fetch.mockImplementation(async (_url: URL, init: RequestInit) => {
      const { action } = JSON.parse(String(init.body));
      if (action === 'start') return Response.json({
        userCode: 'ABCD-EFGH', deviceCode: requestId, expiresAt: new Date(Date.now() + 1_000).toISOString(),
      });
      if (action === 'poll') return Response.json({ status: 'approved' });
      return Response.json(pairing);
    });
    deps.chooseFolder.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    const bridge = await loadBridge();

    const handoff = await bridge.startLocalBridgePairing('drive', 'imago');
    expect(handoff).toEqual({ userCode: 'ABCD-EFGH', url: 'https://pagespace.test/imago/account/local-envs/connect/ABCD-EFGH', opened: true });
    expect(await bridge.startLocalBridgePairing('drive', 'imago')).toEqual(handoff);
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_000);

    expect(deps.focus).toHaveBeenCalledWith({ steal: true });
    await vi.waitFor(() => expect(deps.chooseFolder).toHaveBeenCalledOnce());
  });

  test.each(['folder', 'permissions'])('shows how to retry after cancelling the %s dialog', async (stage) => {
    deps.fetch.mockImplementation(async () => Response.json(pairing));
    if (stage === 'folder') deps.chooseFolder.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    else deps.consent.mockResolvedValueOnce(null);
    const bridge = await loadBridge();

    expect(await bridge.pairLocalBridge(requestId)).toBe(false);
    expect(deps.message).toHaveBeenCalledWith(expect.objectContaining({
      detail: expect.stringContaining('Choose Connect this computer again'),
    }));
    expect(deps.keychain).not.toHaveBeenCalled();
  });

  test('blocks pairing until a session or deployment change completes', async () => {
    const bridge = await loadBridge();

    await bridge.withLocalBridgesStopped(async () => {
      expect(await bridge.pairLocalBridge(requestId)).toBe(false);
      expect(deps.fetch).not.toHaveBeenCalled();
    });
  });

  test('shows a fallback on a platform without Desktop pairing', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

    expect(await (await loadBridge()).pairLocalBridge(requestId)).toBe(false);
    expect(deps.message).toHaveBeenCalledWith(expect.objectContaining({
      detail: expect.stringContaining('Advanced setup with the PageSpace CLI'),
    }));
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  test('requires a host-only session cookie from the pairing endpoint', async () => {
    deps.getCookies.mockResolvedValue([{ value: 'domain-session', hostOnly: false, httpOnly: true }]);

    expect(await (await loadBridge()).pairLocalBridge(requestId)).toBe(false);
    expect(deps.getCookies).toHaveBeenCalledWith({
      url: 'https://pagespace.test/api/env-bridge/desktop-pairing',
      name: 'session',
    });
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  test('rejects a host cookie without a matching Desktop session', async () => {
    deps.getSession.mockResolvedValue(null);
    expect(await (await loadBridge()).pairLocalBridge(requestId)).toBe(false);
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  test('does not finalize or launch if Keychain refuses to store the device key', async () => {
    deps.fetch.mockResolvedValue(Response.json(pairing));
    deps.keychain.mockRejectedValue(new Error('keychain locked'));

    expect(await (await loadBridge()).pairLocalBridge(requestId)).toBe(false);
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    expect(deps.fetch).toHaveBeenCalledWith(
      new URL('https://pagespace.test/api/env-bridge/desktop-pairing'),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer host-session' }),
        redirect: 'error',
      }),
    );
    expect(deps.fork).not.toHaveBeenCalled();
  });

  test('Windows confirms consent, stores the encrypted key before enrollment and stops via IPC', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const windowsRootId = '9'.repeat(48);
    const encrypted = Buffer.from('encrypted mock record');
    deps.rootId.mockResolvedValue(windowsRootId);
    deps.encryptionAvailable.mockReturnValue(true);
    deps.encrypt.mockReturnValue(encrypted);
    deps.decrypt.mockImplementation(() => deps.encrypt.mock.calls[0][0]);
    deps.message.mockResolvedValueOnce({ response: 1 }) // Customize permissions.
      .mockResolvedValueOnce({ response: 0 }) // Allow writes.
      .mockResolvedValueOnce({ response: 1 }) // Skip commands.
      .mockResolvedValueOnce({ response: 0 }) // Allow terminals.
      .mockResolvedValueOnce({ response: 0 }); // Confirm connection.
    deps.fetch.mockImplementation(async (_url: URL, init: RequestInit) => {
      const { action, permissions } = JSON.parse(String(init.body));
      if (action === 'inspect') return Response.json(pairing);
      if (action === 'status') return Response.json({}, { status: 404 });
      expect(permissions).toEqual({ write: true, execute: false, terminal: true });
      expect(await readFile(join(deps.basePath, 'local-environments', `${envId}.dpapi`))).toEqual(encrypted);
      return Response.json({});
    });
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      send: vi.fn(),
      disconnect: vi.fn(() => { queueMicrotask(() => child.emit('close')); }),
      kill: vi.fn(),
    });
    deps.fork.mockReturnValue(child);

    const bridge = await loadBridge();
    expect(await bridge.pairLocalBridge(requestId)).toBe(true);
    expect(deps.keychain).not.toHaveBeenCalled();
    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({ windowsRootId, operationLimit: { ops: ['fs_read', 'fs_write', 'pty_open'], checkpoint: false } }),
      expect.any(Function),
    );
    await bridge.prepareLocalBridgeQuit();
    expect(child.disconnect).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
  });

  test('Windows refuses enrollment when encrypted storage is unavailable', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    deps.rootId.mockResolvedValue('9'.repeat(48));
    deps.encryptionAvailable.mockReturnValue(false);
    deps.fetch.mockImplementation(async () => Response.json(pairing));

    expect(await (await loadBridge()).pairLocalBridge(requestId)).toBe(false);
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    expect(deps.encrypt).not.toHaveBeenCalled();
    expect(deps.fork).not.toHaveBeenCalled();
  });

  test('recovers a committed enrollment and stops its worker on restart even if tray refresh fails', async () => {
    let secret: string | undefined;
    deps.keychain.mockImplementation(async (action: string, _key: string, value: string) => {
      if (action === 'write') secret = value;
      return action === 'read' ? secret : undefined;
    });
    let enrolled = false;
    deps.fetch.mockImplementation(async (_url: URL, init: RequestInit) => {
      const { action } = JSON.parse(String(init.body));
      if (action === 'inspect') return Response.json(pairing);
      if (action === 'status') return Response.json({}, { status: enrolled ? 200 : 404 });
      expect(secret).toBeTruthy();
      enrolled = true;
      throw new Error('response lost');
    });
    const child = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      kill: vi.fn().mockImplementation(() => { queueMicrotask(() => child.emit('close')); return true; }),
    });
    deps.fork.mockReturnValue(child);

    const bridge = await loadBridge();
    expect(await bridge.pairLocalBridge(requestId)).toBe(true);
    expect(deps.fork).toHaveBeenCalledTimes(1);
    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({ operationLimit: { ops: ['fs_read'], checkpoint: false } }),
      expect.any(Function),
    );
    child.emit('message', 'connected');
    expect(bridge.localBridgeMenuItems()[0].label).toBe('Project · Connected');
    await bridge.initializeLocalBridges(() => { throw new Error('Tray is destroyed'); });
    await bridge.prepareLocalBridgeQuit();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(deps.stopNative).toHaveBeenCalledTimes(1);
    expect(bridge.localBridgeQuitReady).toBe(true);
    expect(bridge.localBridgeMenuItems()[0].label).toBe('Project · Disconnected');
  });
});
