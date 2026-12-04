import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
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
    expect(bridge.localBridgeMenuItems()[0].label).toBe('Project (xxxxxx) · Connected');
    await bridge.initializeLocalBridges(() => { throw new Error('Tray is destroyed'); });
    await bridge.prepareLocalBridgeQuit();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(deps.stopNative).toHaveBeenCalledTimes(1);
    expect(bridge.localBridgeQuitReady).toBe(true);
    expect(bridge.localBridgeMenuItems()[0].label).toBe('Project (xxxxxx) · Disconnected');
  });
});

describe('Editing an existing Desktop pairing', () => {
  const originalPermissions = { write: true, execute: false, terminal: false };
  const updatedPermissions = { write: true, execute: true, terminal: false };
  let saved: string;

  function worker() {
    const child = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      kill: vi.fn(() => { queueMicrotask(() => child.emit('close')); return true; }),
    });
    return child;
  }

  async function connect() {
    deps.consent.mockResolvedValue(JSON.stringify(originalPermissions));
    deps.keychain.mockImplementation(async (action: string, _envId: string, data: string) => {
      if (action === 'write' || action === 'update') saved = data;
      return action === 'read' ? saved : undefined;
    });
    deps.fetch.mockImplementation(async (_url: URL, options: RequestInit) => {
      const { action } = JSON.parse(String(options.body));
      expect(['inspect', 'status']).toContain(action);
      return Response.json(action === 'inspect' ? pairing : { enrolled: true });
    });
    const oldWorker = worker();
    deps.fork.mockReturnValueOnce(oldWorker).mockImplementation(worker);
    const bridge = await loadBridge();
    expect(await bridge.pairLocalBridge(requestId)).toBe(true);
    return { bridge, oldWorker };
  }

  function menuAction(bridge: Awaited<ReturnType<typeof loadBridge>>, label: string) {
    const submenu = bridge.localBridgeMenuItems()[0].submenu;
    if (!Array.isArray(submenu)) throw new Error('Expected a pairing submenu');
    const item = submenu.find((entry) => entry.label === label);
    expect(item).toBeDefined();
    expect(item?.enabled).not.toBe(false);
    item?.click?.(undefined as never, undefined, undefined as never);
  }

  function chooseCommands(save = true) {
    deps.message.mockResolvedValueOnce({ response: 0 }) // Review current permissions.
      .mockResolvedValueOnce({ response: 1 }) // Keep writes enabled.
      .mockResolvedValueOnce({ response: 0 }) // Enable commands.
      .mockResolvedValueOnce({ response: 1 }) // Keep terminals disabled.
      .mockResolvedValueOnce({ response: save ? 0 : 1 });
  }

  test('shows saved choices and updates only native consent, then starts one replacement worker', async () => {
    const { bridge, oldWorker } = await connect();
    const original = JSON.parse(saved);
    chooseCommands();
    menuAction(bridge, 'Edit permissions…');

    await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledTimes(2));
    expect(deps.message.mock.calls[0][0].detail).toContain('Run commands: Off');
    expect(deps.message.mock.calls[4][0].detail).toContain('Run commands: On');
    expect(oldWorker.kill).toHaveBeenCalledOnce();
    expect(JSON.parse(saved)).toEqual({ ...original, localPermissions: updatedPermissions });
    const replacement = deps.fork.mock.results[1].value;
    expect(replacement.send).toHaveBeenCalledWith(expect.objectContaining({
      root: original.root,
      operationLimit: { ops: ['fs_read', 'fs_write', 'exec'], checkpoint: false },
      credential: expect.objectContaining({ enrollmentId: original.enrollmentId, privateKey: original.privateKey }),
    }), expect.any(Function));
  });

  test('cancel at final review leaves storage and the running worker intact', async () => {
    const { bridge, oldWorker } = await connect();
    const original = saved;
    chooseCommands(false);
    menuAction(bridge, 'Edit permissions…');

    await vi.waitFor(() => expect(deps.message).toHaveBeenCalledTimes(5));
    expect(saved).toBe(original);
    expect(oldWorker.kill).not.toHaveBeenCalled();
    expect(deps.fork).toHaveBeenCalledOnce();
  });

  test('an owner session that expires during consent cannot change the pairing', async () => {
    const { bridge, oldWorker } = await connect();
    const original = saved;
    chooseCommands();
    deps.getSession.mockResolvedValueOnce({ origin: pairing.origin, sessionToken: 'host-session' }).mockResolvedValueOnce(null);
    menuAction(bridge, 'Edit permissions…');

    await vi.waitFor(() => expect(deps.message).toHaveBeenLastCalledWith(expect.objectContaining({
      detail: expect.stringContaining('Sign in to PageSpace Desktop'),
    })));
    expect(saved).toBe(original);
    expect(deps.keychain.mock.calls.some(([action]) => action === 'update')).toBe(false);
    expect(oldWorker.kill).not.toHaveBeenCalled();
  });

  test('recovers the previous connection if encrypted storage refuses the update', async () => {
    const { bridge } = await connect();
    const original = saved;
    deps.keychain.mockImplementation(async (action: string) => {
      if (action === 'update') throw new Error('Storage is locked');
      return action === 'read' ? saved : undefined;
    });
    chooseCommands();
    menuAction(bridge, 'Edit permissions…');

    await vi.waitFor(() => expect(deps.message).toHaveBeenLastCalledWith(expect.objectContaining({
      message: 'Could not update Desktop permissions.',
    })));
    expect(saved).toBe(original);
    expect(deps.fork).toHaveBeenCalledTimes(2);
    expect(deps.fork.mock.results[1].value.send).toHaveBeenCalledWith(expect.objectContaining({
      operationLimit: { ops: ['fs_read', 'fs_write'], checkpoint: false },
    }), expect.any(Function));
  });

  test('uses the saved permissions on a manual reconnect if the automatic restart fails', async () => {
    const { bridge } = await connect();
    chooseCommands();
    deps.fork.mockImplementationOnce(() => { throw new Error('Worker launch failed'); });
    menuAction(bridge, 'Edit permissions…');

    await vi.waitFor(() => expect(deps.message).toHaveBeenLastCalledWith(expect.objectContaining({
      message: 'Permissions saved. Could not reconnect.',
    })));
    expect(JSON.parse(saved).localPermissions).toEqual(updatedPermissions);
    menuAction(bridge, 'Reconnect');
    await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledTimes(3));
    expect(deps.fork.mock.results[2].value.send).toHaveBeenCalledWith(expect.objectContaining({
      operationLimit: { ops: ['fs_read', 'fs_write', 'exec'], checkpoint: false },
    }), expect.any(Function));
  });

  test('does not report a failed permission restart after the replacement worker connected', async () => {
    const { bridge } = await connect();
    chooseCommands();
    menuAction(bridge, 'Edit permissions…');
    await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledTimes(2));

    const replacement = deps.fork.mock.results[1].value;
    replacement.emit('message', 'connected');
    expect(bridge.localBridgeMenuItems()[0].label).toBe('Project (xxxxxx) · Connected');
    replacement.emit('message', 'reconnecting');
    replacement.emit('close');

    expect(bridge.localBridgeMenuItems()[0].label).toBe('Project (xxxxxx) · Disconnected');
    expect(deps.message).not.toHaveBeenCalledWith(expect.objectContaining({
      message: 'Permissions saved. Could not reconnect.',
    }));
  });

  test('Windows replaces the encrypted record and reconnects with the same folder and key', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    deps.rootId.mockResolvedValue('9'.repeat(48));
    deps.encryptionAvailable.mockReturnValue(true);
    deps.encrypt.mockImplementation((data: string) => Buffer.from(data).reverse());
    deps.decrypt.mockImplementation((data: Buffer) => Buffer.from(data).reverse().toString('utf8'));
    deps.fetch.mockImplementation(async (_url: URL, options: RequestInit) => {
      const { action } = JSON.parse(String(options.body));
      expect(['inspect', 'status']).toContain(action);
      return Response.json(action === 'inspect' ? pairing : { enrolled: true });
    });
    deps.fork.mockImplementation(() => {
      const child = worker();
      return Object.assign(child, { connected: true, disconnect: vi.fn(() => queueMicrotask(() => child.emit('close'))) });
    });
    const bridge = await loadBridge();
    expect(await bridge.pairLocalBridge(requestId)).toBe(true);
    const directory = join(deps.basePath, 'local-environments');
    const path = join(directory, `${envId}.dpapi`);
    const original = JSON.parse(deps.decrypt(await readFile(path)));
    deps.message.mockClear();
    chooseCommands();
    menuAction(bridge, 'Edit permissions…');

    await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledTimes(2));
    expect(JSON.parse(deps.decrypt(await readFile(path)))).toEqual({
      ...original, localPermissions: { ...original.permissions, execute: true },
    });
    expect((await readdir(directory)).sort()).toEqual([envId, `${envId}.dpapi`]);
    expect(deps.fork.mock.results[0].value.disconnect).toHaveBeenCalledOnce();
    expect(deps.fork.mock.results[1].value.send).toHaveBeenCalledWith(expect.objectContaining({
      root: original.root,
      windowsRootId: original.windowsRootId,
      credential: expect.objectContaining({ privateKey: original.privateKey, enrollmentId: original.enrollmentId }),
      operationLimit: { ops: ['fs_read', 'exec'], checkpoint: false },
    }), expect.any(Function));
  });

  test('a missing server enrollment after saving never falls back to finalizing a pairing', async () => {
    const { bridge } = await connect();
    chooseCommands();
    deps.fetch.mockResolvedValueOnce(Response.json({ enrolled: true }))
      .mockResolvedValueOnce(Response.json({ enrolled: true }))
      .mockImplementation(async (_url: URL, options: RequestInit) => {
        expect(JSON.parse(String(options.body)).action).toBe('status');
        return Response.json({}, { status: 404 });
      });
    menuAction(bridge, 'Edit permissions…');
    await vi.waitFor(() => expect(deps.message).toHaveBeenLastCalledWith(expect.objectContaining({
      message: 'Permissions saved. Could not reconnect.',
    })));
    expect(JSON.parse(saved).localPermissions).toEqual(updatedPermissions);
    menuAction(bridge, 'Reconnect');
    await vi.waitFor(() => expect(deps.message).toHaveBeenLastCalledWith(expect.objectContaining({
      message: 'Could not connect this computer',
    })));
    expect(deps.fetch.mock.calls.slice(2).map(([, options]) => JSON.parse(String(options.body)).action)).toEqual([
      'status', 'status', 'status', 'status',
    ]);
    expect(deps.fork).toHaveBeenCalledOnce();
  });
});
