import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const deps = vi.hoisted(() => ({
  basePath: '', keychain: vi.fn(), consent: vi.fn(), fork: vi.fn(), message: vi.fn(), fetch: vi.fn(),
  getCookies: vi.fn(), getSession: vi.fn(), chooseFolder: vi.fn(), stopNative: vi.fn(async () => undefined),
  openExternal: vi.fn(), focus: vi.fn(), rootId: vi.fn(), macRootId: vi.fn(), mainWindow: null as unknown,
  encrypt: vi.fn(), decrypt: vi.fn(), encryptionAvailable: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { whenReady: async () => {}, getPath: () => deps.basePath, getAppPath: () => '/app', focus: deps.focus },
  dialog: { showOpenDialog: deps.chooseFolder, showMessageBox: deps.message },
  session: { defaultSession: { cookies: { get: deps.getCookies } } },
  shell: { openExternal: deps.openExternal },
  safeStorage: { isEncryptionAvailable: deps.encryptionAvailable, encryptString: deps.encrypt, decryptString: deps.decrypt },
}));
vi.mock('./../local-bridge-native', () => ({ bridgeConsent: deps.consent, bridgeKeychain: deps.keychain, localBridgeNativeExecutable: () => '/app/native-support', stopNativeBridgeTools: deps.stopNative, windowsBridgeRootId: deps.rootId, macBridgeRootId: deps.macRootId }));
vi.mock('./../auth-session', () => ({ getOrLoadSession: deps.getSession }));
vi.mock('./../app-url', () => ({ getAppOrigin: () => 'https://pagespace.test' }));
vi.mock('./../state', () => ({ isQuitting: false, get mainWindow() { return deps.mainWindow; }, setIsQuitting: vi.fn() }));
vi.mock('node:child_process', () => ({ fork: deps.fork }));
vi.mock('node:os', async (importOriginal) => ({ ...await importOriginal<typeof import('node:os')>(), release: () => '24.4.0' }));

const envId = 'x'.repeat(24);
const pairing = {
  envId, enrollmentId: `dsk_${envId}`, ownerId: 'owner', account: 'owner@pagespace.test',
  driveId: 'drive', driveName: 'Project', origin: 'https://pagespace.test',
  serverKeyId: 'server', serverPublicKey: 'public-key',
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
  deps.mainWindow = null;
  deps.macRootId.mockRejectedValue(new Error('no helper here'));
  deps.consent.mockResolvedValue(JSON.stringify({ accessLevel: 'ask_me' }));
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

  test.each(['folder', 'consent'])('shows how to retry after cancelling the %s dialog', async (stage) => {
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

  test('before the folder picker opens, ONE dialog explains what is happening: the account, the drive, and that the folder is what PageSpace may work in', async () => {
    const state = connectedWorker();
    const bridge = await loadBridge();

    expect(await bridge.pairLocalBridge(requestId)).toBe(true);
    // The person approved a code in a browser, possibly minutes ago. Until this dialog, the next thing
    // that happened was their file browser opening with no word as to why.
    expect(deps.message).toHaveBeenCalledOnce();
    const notice = deps.message.mock.calls[0][0];
    expect(notice.message).toMatch(/folder/i);
    expect(notice.detail).toContain('PageSpace account: owner@pagespace.test');
    expect(notice.detail).toContain('Drive: Project');
    expect(notice.detail).toMatch(/folder/i);
    expect(notice.detail).toMatch(/without asking you/i);
    // It is a choice, not a statement.
    expect(notice.buttons).toEqual(['Choose folder', 'Not now']);
    expect(notice.defaultId).toBe(0);
    expect(deps.chooseFolder).toHaveBeenCalledOnce();
    void state;
  });

  test('choosing "Not now" on the notice connects nothing and says how to retry', async () => {
    deps.fetch.mockImplementation(async () => Response.json(pairing));
    deps.message.mockResolvedValueOnce({ response: 1 });
    const bridge = await loadBridge();

    expect(await bridge.pairLocalBridge(requestId)).toBe(false);
    expect(deps.chooseFolder).not.toHaveBeenCalled();
    expect(deps.keychain).not.toHaveBeenCalled();
    expect(deps.message).toHaveBeenCalledWith(expect.objectContaining({
      detail: expect.stringContaining('Choose Connect this computer again'),
    }));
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

  test('asks for a Desktop update, not a Keychain check, when PageSpace answers in a shape this build cannot read', async () => {
    // A newer server renamed or added a required field: the older build cannot parse the pairing details.
    const secret = 'server-signing-secret-value';
    const { serverPublicKey: _dropped, ...newerShape } = pairing;
    deps.fetch.mockResolvedValue(Response.json({ ...newerShape, serverSigningKey: secret, account: 42 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(await (await loadBridge()).pairLocalBridge(requestId)).toBe(false);

    expect(deps.message).toHaveBeenCalledOnce();
    const shown = deps.message.mock.calls[0][0] as { message: string; detail: string };
    expect(shown.message).toBe('Could not connect this computer');
    expect(shown.detail).toContain('Update PageSpace Desktop to connect this computer.');
    expect(shown.detail).not.toMatch(/Keychain|network/);
    expect(deps.keychain).not.toHaveBeenCalled();
    expect(deps.fork).not.toHaveBeenCalled();

    // The warning names which fields failed, and nothing the server sent.
    const logged = warn.mock.calls.find(([line]) => String(line).includes('cannot read'));
    expect(logged).toBeDefined();
    const serialized = JSON.stringify(logged);
    expect(serialized).toContain('serverPublicKey');
    expect(serialized).toContain('account');
    for (const value of [secret, envId, 'owner', 'Project', 'host-session']) {
      expect(serialized).not.toContain(value);
    }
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

  test.each([
    ['Ask me', 1, 'ask_me', false],
    ['Files only', 0, 'files_only', false],
    ['Full access', 2, 'full_access', true],
  ] as const)('Windows: ONE consent dialog offers the three levels (%s chosen); Full access is confirmed once', async (_chosen, picked, accessLevel, confirmed) => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const windowsRootId = '9'.repeat(48);
    const encrypted = Buffer.from('encrypted mock record');
    deps.rootId.mockResolvedValue(windowsRootId);
    deps.encryptionAvailable.mockReturnValue(true);
    deps.encrypt.mockReturnValue(encrypted);
    deps.decrypt.mockImplementation(() => deps.encrypt.mock.calls[0][0]);
    deps.message.mockResolvedValueOnce({ response: 0 }); // The notice that explains the folder picker, and offers a way out.
    deps.message.mockResolvedValueOnce({ response: picked }); // The one dialog: its buttons are the levels and Cancel.
    if (confirmed) deps.message.mockResolvedValueOnce({ response: 0 }); // The one confirmation Full access asks for.
    deps.fetch.mockImplementation(async (_url: URL, init: RequestInit) => {
      const { action, accessLevel: sent } = JSON.parse(String(init.body));
      if (action === 'inspect') return Response.json(pairing);
      if (action === 'status') return Response.json({}, { status: 404 });
      // The level the owner chose is what the computer is created at, inside the signed proof.
      expect(action).toBe('finalize');
      expect(sent).toBe(accessLevel);
      expect(await readFile(join(deps.basePath, 'local-environments', `${envId}.dpapi`))).toEqual(encrypted);
      return Response.json({ enrolled: true, accessLevel });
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
    // The folder notice, then ONE dialog (plus the single Full access confirmation), naming the account, the drive and the folder.
    expect(deps.message).toHaveBeenCalledTimes(confirmed ? 3 : 2);
    const consent = deps.message.mock.calls[1][0] as { message: string; detail: string; buttons: string[]; defaultId: number; cancelId: number };
    expect(consent.message).toBe('Allow this computer to connect?');
    expect(consent.detail).toContain('PageSpace account: owner@pagespace.test');
    expect(consent.detail).toContain('Drive: Project');
    // The folder as it is on disk (the path is resolved before it is shown or stored).
    expect(consent.detail).toContain(`Folder: ${await realpath(deps.basePath)}`);
    expect(consent.buttons).toEqual(['Files only', 'Ask me', 'Full access', 'Cancel']);
    expect(consent.defaultId).toBe(1);
    expect(consent.cancelId).toBe(3);
    if (confirmed) {
      const warning = deps.message.mock.calls[2][0] as { message: string; detail: string };
      expect(warning.message).toBe('Give this computer Full access?');
      expect(warning.detail).toContain('an agent can run any command and open terminals on this computer without asking you');
    }
    expect(deps.keychain).not.toHaveBeenCalled();
    // The worker carries the key pair and nothing about limits or the owner: the access level alone decides (LEN-7).
    const launch = child.send.mock.calls[0][0];
    expect(launch).toEqual(expect.objectContaining({ windowsRootId }));
    expect(launch).not.toHaveProperty('operationLimit');
    expect(launch.credential).not.toHaveProperty('ownerApproval');
    await bridge.prepareLocalBridgeQuit();
    expect(child.disconnect).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
  });

  test('Windows: cancelling at the Full access confirmation pairs nothing', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    deps.rootId.mockResolvedValue('9'.repeat(48));
    deps.encryptionAvailable.mockReturnValue(true);
    deps.message.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 2 }).mockResolvedValueOnce({ response: 1 });
    deps.fetch.mockImplementation(async () => Response.json(pairing));
    const bridge = await loadBridge();
    expect(await bridge.pairLocalBridge(requestId)).toBe(false);
    expect(deps.fetch).toHaveBeenCalledOnce();
    expect(deps.encrypt).not.toHaveBeenCalled();
    expect(deps.fork).not.toHaveBeenCalled();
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
      if (action === 'status') return enrolled ? Response.json({ enrolled: true, accessLevel: 'ask_me' }) : Response.json({}, { status: 404 });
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
      expect.objectContaining({ credential: expect.objectContaining({ envId, enrollmentId: `dsk_${envId}` }) }),
      expect.any(Function),
    );
    expect(child.send.mock.calls[0][0]).not.toHaveProperty('operationLimit');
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

/**
 * A connected computer, as the enrollment above leaves it: a journal, an
 * encrypted record with the level, and one running worker.
 */
function connectedWorker() {
  let saved: string;
  deps.keychain.mockImplementation(async (action: string, _envId: string, data: string) => {
    if (action === 'write' || action === 'update') saved = data;
    return action === 'read' || action === 'read-quiet' ? saved : undefined;
  });
  deps.fetch.mockImplementation(async (_url: URL, options: RequestInit) => {
    const { action } = JSON.parse(String(options.body));
    expect(['inspect', 'status']).toContain(action);
    return Response.json(action === 'inspect' ? pairing : { enrolled: true, accessLevel: 'ask_me' });
  });
  const worker = () => {
    const child = Object.assign(new EventEmitter(), {
      stderr: new PassThrough(),
      send: vi.fn(),
      kill: vi.fn(() => { queueMicrotask(() => child.emit('close')); return true; }),
    });
    return child;
  };
  deps.fork.mockReset().mockImplementation(worker);
  return {
    saved: () => saved,
    replace: (next: Record<string, unknown>) => { saved = JSON.stringify(next); },
    worker,
  };
}

function menuAction(bridge: Awaited<ReturnType<typeof loadBridge>>, label: string) {
  const submenu = bridge.localBridgeMenuItems()[0].submenu;
  if (!Array.isArray(submenu)) throw new Error('Expected a pairing submenu');
  const item = submenu.find((entry) => entry.label === label);
  expect(item).toBeDefined();
  expect(item?.enabled).not.toBe(false);
  item?.click?.(undefined as never, undefined, undefined as never);
}

describe('LEN-10 — "Edit permissions" is the one setting the owner sees in Imago and Classic', () => {
  test('it opens the computer’s settings page in the app window: no dialog, no restart, the connection untouched', async () => {
    const state = connectedWorker();
    const window = { isDestroyed: () => false, isMinimized: () => false, restore: vi.fn(), show: vi.fn(), focus: vi.fn(), loadURL: vi.fn(async () => undefined) };
    deps.mainWindow = window as never;
    const bridge = await loadBridge();
    expect(await bridge.pairLocalBridge(requestId)).toBe(true);
    const running = deps.fork.mock.results[0].value;
    const before = state.saved();

    menuAction(bridge, 'Edit permissions…');
    await vi.waitFor(() => expect(window.loadURL).toHaveBeenCalledOnce());

    // The same page the account page links to, where the level control is.
    expect(window.loadURL).toHaveBeenCalledWith(`https://pagespace.test/dashboard/drive/settings/environments?env=${envId}`);
    expect(window.show).toHaveBeenCalled();
    // Only the pairing's own folder notice was ever shown, and the worker was never stopped: a level saved on that
    // page reaches the connection as a signed update, so nothing needs a reconnect. "Edit permissions" itself
    // opens no dialog.
    expect(deps.consent).toHaveBeenCalledTimes(1);
    expect(deps.message).toHaveBeenCalledTimes(1);
    // The folder notice (with a window present it is invoked as (window, options); read the options either way).
    const noticeCall = deps.message.mock.calls[0] as unknown[];
    const notice = noticeCall.find((arg) => (arg as { message?: string })?.message) as { message: string };
    expect(notice.message).toMatch(/folder/i);
    expect(running.kill).not.toHaveBeenCalled();
    expect(deps.fork).toHaveBeenCalledOnce();
    expect(state.saved()).toBe(before);
  });

  test('with no app window, nothing happens and nothing is reported as saved', async () => {
    connectedWorker();
    const bridge = await loadBridge();
    expect(await bridge.pairLocalBridge(requestId)).toBe(true);
    menuAction(bridge, 'Edit permissions…');
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The pairing's folder notice is the only message box; Edit permissions itself opens none.
    expect(deps.message).toHaveBeenCalledTimes(1);
    expect(deps.fork).toHaveBeenCalledOnce();
  });
});

describe('LEN-7 — a pairing made before access levels chooses one the next time it connects', () => {
  const legacySwitches = { write: false, execute: false, terminal: false };
  /** Connect normally, then turn the stored record into one an older Desktop build wrote. */
  async function legacyPairing() {
    const state = connectedWorker();
    const bridge = await loadBridge();
    expect(await bridge.pairLocalBridge(requestId)).toBe(true);
    const current = JSON.parse(state.saved());
    const { accessLevel: _chosen, ...older } = current;
    state.replace({ ...older, permissions: legacySwitches });
    // The choice is made the next time the computer CONNECTS: disconnect it, as the owner would from the menu.
    menuAction(bridge, 'Disconnect');
    await vi.waitFor(() => expect(bridge.localBridgeMenuItems()[0].label).toBe('Project (xxxxxx) · Disconnected'));
    return { bridge, state, current };
  }

  test('the owner chooses ONCE, in the single consent dialog; PageSpace is told, the choice is kept, and the worker starts with no legacy limit', async () => {
    const { bridge, state, current } = await legacyPairing();
    const patches: Array<{ url: string; method: string; body: unknown; headers: Record<string, string> }> = [];
    deps.fetch.mockImplementation(async (url: URL, options: RequestInit) => {
      const { action } = JSON.parse(String(options.body));
      if (action === 'inspect') return Response.json(pairing);
      // PageSpace holds no level for this computer yet.
      if (action === 'status') return Response.json({ enrolled: true, accessLevel: null });
      patches.push({ url: url.href, method: options.method ?? 'GET', body: JSON.parse(String(options.body)), headers: options.headers as Record<string, string> });
      return Response.json({ env: { id: envId }, accessLevel: 'files_only', machine: 'acknowledged', effectiveLevel: 'files_only' });
    });
    deps.consent.mockResolvedValueOnce(JSON.stringify({ accessLevel: 'files_only' }));

    expect(await bridge.pairLocalBridge(requestId)).toBe(true);

    // ONE dialog, with the same content the pairing consent has: the account, the drive, this folder, the three levels.
    expect(deps.consent).toHaveBeenCalledTimes(2);
    const content = deps.consent.mock.calls[1][0];
    expect(content.identity).toEqual([
      'PageSpace account: owner@pagespace.test', 'Deployment: https://pagespace.test', 'Drive: Project', `Folder: ${current.root}`,
    ]);
    expect(content.defaultLevel).toBe('ask_me');
    expect(content.levels.map((level: { level: string }) => level.level)).toEqual(['files_only', 'ask_me', 'full_access']);
    expect(content.fullAccessWarning).toContain('a seatbelt for common accidents and not a boundary');
    // The owner's level, through the owner-only setting the web uses.
    expect(patches).toEqual([{
      url: `https://pagespace.test/api/drives/drive/envs/${envId}`, method: 'PATCH',
      body: { accessLevel: 'files_only' }, headers: expect.objectContaining({ Authorization: 'Bearer host-session', Origin: 'https://pagespace.test' }),
    }]);
    // Kept beside the record; the old switches stay where they were, unread.
    expect(JSON.parse(state.saved())).toMatchObject({ accessLevel: 'files_only', permissions: legacySwitches });
    // One replacement worker, told nothing about limits: the level arrives as a signed update.
    expect(deps.fork).toHaveBeenCalledTimes(2);
    const launch = deps.fork.mock.results[1].value.send.mock.calls[0][0];
    expect(launch).not.toHaveProperty('operationLimit');
    expect(launch.credential).not.toHaveProperty('ownerApproval');
  });

  test('a saved pairing whose account is stored ciphertext shows the readable account PageSpace sends', async () => {
    const { bridge, state, current } = await legacyPairing();
    state.replace({ ...current, accessLevel: undefined, account: `${'a'.repeat(32)}:${'b'.repeat(32)}:abcd` });
    deps.fetch.mockImplementation(async (_url: URL, options: RequestInit) => {
      const { action } = JSON.parse(String(options.body));
      return Response.json(action === 'inspect' ? pairing : { enrolled: true, accessLevel: null, account: 'owner@pagespace.test' });
    });
    deps.consent.mockResolvedValueOnce(null);

    await bridge.pairLocalBridge(requestId);
    expect(deps.consent.mock.calls[1][0].identity[0]).toBe('PageSpace account: owner@pagespace.test');
  });

  test('a cancelled dialog connects nothing, tells PageSpace nothing, and asks again next time', async () => {
    const { bridge, state } = await legacyPairing();
    const before = state.saved();
    deps.fetch.mockImplementation(async (_url: URL, options: RequestInit) => {
      const { action } = JSON.parse(String(options.body));
      expect(['inspect', 'status']).toContain(action);
      return Response.json(action === 'inspect' ? pairing : { enrolled: true, accessLevel: null });
    });
    deps.consent.mockResolvedValueOnce(null);

    expect(await bridge.pairLocalBridge(requestId)).toBe(true);
    expect(deps.fork).toHaveBeenCalledOnce();
    expect(state.saved()).toBe(before);
    expect(bridge.localBridgeMenuItems()[0].label).toBe('Project (xxxxxx) · Disconnected');
  });

  test('an owner who already chose a level on the web is not asked: PageSpace’s level is simply kept', async () => {
    const { bridge, state } = await legacyPairing();
    deps.fetch.mockImplementation(async (_url: URL, options: RequestInit) => {
      const { action } = JSON.parse(String(options.body));
      expect(['inspect', 'status']).toContain(action);
      return Response.json(action === 'inspect' ? pairing : { enrolled: true, accessLevel: 'full_access' });
    });
    deps.consent.mockClear();

    expect(await bridge.pairLocalBridge(requestId)).toBe(true);
    expect(deps.consent).not.toHaveBeenCalled();
    expect(JSON.parse(state.saved())).toMatchObject({ accessLevel: 'full_access' });
    expect(deps.fork).toHaveBeenCalledTimes(2);
  });

  test('if PageSpace refuses the level, nothing is kept and nothing connects — the owner is told', async () => {
    const { bridge, state } = await legacyPairing();
    const before = state.saved();
    deps.fetch.mockImplementation(async (url: URL, options: RequestInit) => {
      const { action } = JSON.parse(String(options.body));
      if (action === 'inspect') return Response.json(pairing);
      if (action === 'status') return Response.json({ enrolled: true, accessLevel: null });
      expect(url.pathname).toBe(`/api/drives/drive/envs/${envId}`);
      return Response.json({ error: 'Only this machine’s owner can change its access level' }, { status: 403 });
    });
    deps.consent.mockResolvedValueOnce(JSON.stringify({ accessLevel: 'ask_me' }));

    // The refusal is shown to the owner and the connect ends there.
    expect(await bridge.pairLocalBridge(requestId)).toBe(false);
    expect(deps.message).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringContaining('Only this machine’s owner can change its access level') }));
    expect(state.saved()).toBe(before);
    expect(deps.fork).toHaveBeenCalledOnce();
  });
});

/**
 * LEN-28 — each computer's consent dialog is its own. Removing one computer
 * abandons only that computer's dialog; a sign-out or quit still abandons all.
 */
describe('LEN-28 — two computers, two consent dialogs', () => {
  const envB = 'y'.repeat(24);
  const requestB = 'b'.repeat(43);
  const pairingB = { ...pairing, envId: envB, enrollmentId: `dsk_${envB}`, driveName: 'Other' };

  function twoComputers() {
    const saved = new Map<string, string>();
    deps.keychain.mockImplementation(async (action: string, id: string, data: string) => {
      if (action === 'write' || action === 'update') saved.set(id, data);
      if (action === 'delete') saved.delete(id);
      return action === 'read' ? saved.get(id) : undefined;
    });
    const levels = new Map<string, string | null>([[envId, 'ask_me'], [envB, 'ask_me']]);
    const patches: string[] = [];
    deps.fetch.mockImplementation(async (url: URL, options: RequestInit) => {
      const body = JSON.parse(String(options.body));
      if (body.action === 'inspect') return Response.json(body.requestId === requestB ? pairingB : pairing);
      if (body.action === 'status') return Response.json({ enrolled: true, accessLevel: levels.get(body.envId) ?? null });
      patches.push(url.pathname);
      return Response.json({ accessLevel: body.accessLevel });
    });
    const workers = new Map<string, EventEmitter & { send: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn> }>();
    deps.fork.mockReset().mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), {
        send: vi.fn((message: { credential: { envId: string } }) => { workers.set(message.credential.envId, child); }),
        kill: vi.fn(() => { queueMicrotask(() => child.emit('close')); return true; }),
      });
      return child;
    });
    return { saved, levels, patches, workers };
  }

  function submenuOf(bridge: Awaited<ReturnType<typeof loadBridge>>, prefix: string) {
    const item = bridge.localBridgeMenuItems().find((entry) => entry.label?.startsWith(prefix));
    if (!item || !Array.isArray(item.submenu)) throw new Error(`No menu for ${prefix}`);
    return item.submenu;
  }

  test('removing computer A while B’s consent dialog is open leaves B’s dialog open: B connects at the level its owner chooses', async () => {
    const state = twoComputers();
    const bridge = await loadBridge();
    expect(await bridge.pairLocalBridge(requestId)).toBe(true);
    expect(await bridge.pairLocalBridge(requestB)).toBe(true);
    expect(state.workers.size).toBe(2);

    // B becomes a computer paired before levels: disconnect it, and reconnecting asks its owner for a level.
    const { accessLevel: _level, ...older } = JSON.parse(state.saved.get(envB)!);
    state.saved.set(envB, JSON.stringify({ ...older, permissions: { write: false, execute: false, terminal: false } }));
    state.levels.set(envB, null);
    submenuOf(bridge, 'Other').find((entry) => entry.label === 'Disconnect')?.click?.(undefined as never, undefined, undefined as never);
    await vi.waitFor(() => expect(submenuOf(bridge, 'Other').find((entry) => entry.label === 'Reconnect')?.enabled).toBe(true));

    let answerB: (raw: string | null) => void = () => {};
    deps.consent.mockImplementationOnce(() => new Promise<string | null>((resolve) => { answerB = resolve; }));
    const forksBefore = deps.fork.mock.calls.length;
    submenuOf(bridge, 'Other').find((entry) => entry.label === 'Reconnect')?.click?.(undefined as never, undefined, undefined as never);
    await vi.waitFor(() => expect(deps.consent).toHaveBeenCalledTimes(3));

    // A is revoked while B's dialog is open: A is removed.
    state.workers.get(envId)!.emit('message', 'revoked');
    await vi.waitFor(() => expect(state.saved.has(envId)).toBe(false));
    expect(bridge.localBridgeMenuItems().some((entry) => entry.label?.startsWith('Project'))).toBe(false);

    // B's owner answers the dialog that is still theirs: B connects at that level.
    answerB(JSON.stringify({ accessLevel: 'files_only' }));
    await vi.waitFor(() => expect(deps.fork.mock.calls.length).toBe(forksBefore + 1));
    expect(state.patches).toEqual([`/api/drives/drive/envs/${envB}`]);
    expect(JSON.parse(state.saved.get(envB)!)).toMatchObject({ accessLevel: 'files_only' });
  });
});

describe('LEN-28 — the consent dialog registry', () => {
  test('removing A aborts A’s dialog and only A’s; a sign-out or quit aborts every dialog', async () => {
    const { createPermissionDialogs } = await import('../local-bridge-permission-dialog');
    const dialogs = createPermissionDialogs();
    const a = dialogs.open('a');
    const b = dialogs.open('b');
    expect(dialogs.isOpen()).toBe(true);

    dialogs.abort('a');
    expect(a.signal.aborted).toBe(true);
    expect(b.signal.aborted).toBe(false);

    const c = dialogs.open('c');
    dialogs.abortAll();
    expect(b.signal.aborted).toBe(true);
    expect(c.signal.aborted).toBe(true);
  });

  test('a dialog that closes frees only its own slot — never a newer dialog for the same computer', async () => {
    const { createPermissionDialogs } = await import('../local-bridge-permission-dialog');
    const dialogs = createPermissionDialogs();
    const first = dialogs.open('a');
    const second = dialogs.open('a');
    dialogs.close('a', first);
    expect(dialogs.isOpen()).toBe(true);
    dialogs.abort('a');
    expect(second.signal.aborted).toBe(true);
    dialogs.close('a', second);
    expect(dialogs.isOpen()).toBe(false);
  });
});

/**
 * A paired computer stays connected for as long as Desktop runs. Liveness is
 * the worker's own connection, authenticated by the machine key — never the
 * window's login, which signs out, expires and refreshes on its own schedule.
 */
describe('Keep-alive — a paired computer stays connected while Desktop runs', () => {
  async function pairedAndConnected() {
    vi.useFakeTimers();
    const state = connectedWorker();
    const bridge = await loadBridge();
    expect(await bridge.pairLocalBridge(requestId)).toBe(true);
    const child = deps.fork.mock.results[0].value;
    child.emit('message', 'connected');
    deps.fetch.mockClear();
    deps.message.mockClear();
    return { bridge, state, child };
  }

  test.each([
    ['signed out', () => deps.getSession.mockResolvedValue(null)],
    ['refreshed to a new session token', () => deps.getSession.mockResolvedValue({ origin: 'https://pagespace.test', sessionToken: 'refreshed' })],
    ['expired (PageSpace refuses the login)', () => deps.fetch.mockResolvedValue(Response.json({ error: 'Unauthorized' }, { status: 401 }))],
  ])('a login that is %s does not stop the worker: nothing asks the user session whether the computer is alive', async (_case, change) => {
    const { bridge, child } = await pairedAndConnected();
    change();

    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(child.kill).not.toHaveBeenCalled();
    expect(deps.fetch).not.toHaveBeenCalled();
    expect(bridge.localBridgeMenuItems()[0].label).toBe('Project (xxxxxx) · Connected');
  });

  const latestWorker = () => deps.fork.mock.results[deps.fork.mock.results.length - 1].value;

  test('a worker that exits on its own is restarted with the same machine credential, without a dialog or the user login', async () => {
    const { bridge, child } = await pairedAndConnected();
    deps.getSession.mockResolvedValue(null);

    child.emit('close', 1, null);
    expect(bridge.localBridgeMenuItems()[0].label).toBe('Project (xxxxxx) · Reconnecting');
    await vi.advanceTimersByTimeAsync(999);
    expect(deps.fork).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(deps.fork).toHaveBeenCalledTimes(2);
    // The same launch, machine key and all: only the credential's createdAt is minted fresh.
    const withoutCreatedAt = ({ credential: { createdAt: _createdAt, ...credential }, ...launch }: { credential: Record<string, unknown> }) => ({ ...launch, credential });
    expect(withoutCreatedAt(latestWorker().send.mock.calls[0][0])).toEqual(withoutCreatedAt(child.send.mock.calls[0][0]));
    expect(deps.message).not.toHaveBeenCalled();
    expect(deps.fetch).not.toHaveBeenCalled();
    latestWorker().emit('message', 'connected');
    expect(bridge.localBridgeMenuItems()[0].label).toBe('Project (xxxxxx) · Connected');
  });

  test('a worker that keeps failing is retried with capped exponential backoff, forever', async () => {
    await pairedAndConnected();
    const delays = [1, 2, 4, 8, 16, 32, 60, 60, 60].map((seconds) => seconds * 1_000);
    for (const [index, delay] of delays.entries()) {
      latestWorker().emit('close', 1, null);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(deps.fork).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(deps.fork).toHaveBeenCalledTimes(index + 2);
    }
  });

  test('a worker that stayed connected for a while starts the backoff over', async () => {
    await pairedAndConnected();
    for (const delay of [1_000, 2_000, 4_000]) {
      latestWorker().emit('close', 1, null);
      await vi.advanceTimersByTimeAsync(delay);
    }
    latestWorker().emit('message', 'connected');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const forks = deps.fork.mock.calls.length;

    latestWorker().emit('close', null, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deps.fork).toHaveBeenCalledTimes(forks + 1);
  });

  test('time spent reconnecting does not count as a stable connection: the backoff keeps growing', async () => {
    await pairedAndConnected();
    for (const delay of [1_000, 2_000, 4_000]) {
      latestWorker().emit('close', 1, null);
      await vi.advanceTimersByTimeAsync(delay);
    }
    // Connected for a second, then reconnecting for five minutes, then gone.
    latestWorker().emit('message', 'connected');
    await vi.advanceTimersByTimeAsync(1_000);
    latestWorker().emit('message', 'reconnecting');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const forks = deps.fork.mock.calls.length;

    latestWorker().emit('close', 1, null);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(deps.fork).toHaveBeenCalledTimes(forks);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.fork).toHaveBeenCalledTimes(forks + 1);
  });

  test('a connection that held for a minute before it started reconnecting was stable: the backoff starts over', async () => {
    await pairedAndConnected();
    for (const delay of [1_000, 2_000, 4_000]) {
      latestWorker().emit('close', 1, null);
      await vi.advanceTimersByTimeAsync(delay);
    }
    latestWorker().emit('message', 'connected');
    await vi.advanceTimersByTimeAsync(60_000);
    latestWorker().emit('message', 'reconnecting');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const forks = deps.fork.mock.calls.length;

    latestWorker().emit('close', 1, null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deps.fork).toHaveBeenCalledTimes(forks + 1);
  });

  test('a worker that could not be spawned is retried once, not twice', async () => {
    const { child } = await pairedAndConnected();
    child.emit('error', new Error('spawn EACCES'));
    child.emit('close', -13, null);
    await vi.advanceTimersByTimeAsync(10_000);
    // One restart at 1s, then the new worker runs: no second restart from the same exit.
    expect(deps.fork).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['revoked', 'removes the computer'],
    ['superseded', 'says another connection took over'],
  ])('a worker that reports %s is not restarted: it %s', async (status) => {
    const { bridge, child } = await pairedAndConnected();
    child.emit('message', status);
    child.emit('close', 1, null);
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(deps.fork).toHaveBeenCalledOnce();
    if (status === 'revoked') {
      await vi.waitFor(() => expect(bridge.localBridgeMenuItems()[0].label).toBe('Local environments · Disconnected'));
      expect(deps.keychain.mock.calls.some(([action, id]) => action === 'delete' && id === envId)).toBe(true);
    } else {
      expect(bridge.localBridgeMenuItems()[0].label).toBe('Project (xxxxxx) · Disconnected');
      expect(deps.message).toHaveBeenCalledOnce();
      expect(deps.message.mock.calls[0][0].detail).toMatch(/took over/);
    }
  });

  test('Disconnect from the menu stops the worker for good', async () => {
    const { bridge } = await pairedAndConnected();
    menuAction(bridge, 'Disconnect');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(deps.fork).toHaveBeenCalledOnce();
    expect(bridge.localBridgeMenuItems()[0].label).toBe('Project (xxxxxx) · Disconnected');
  });

  test('Disconnect while a restart is waiting cancels the restart', async () => {
    const { bridge, child } = await pairedAndConnected();
    child.emit('close', 1, null);
    menuAction(bridge, 'Disconnect');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(deps.fork).toHaveBeenCalledOnce();
    expect(bridge.localBridgeMenuItems()[0].label).toBe('Project (xxxxxx) · Disconnected');
  });

  test.each(['quit', 'sign-out'])('a %s while a restart is waiting cancels the restart', async (event) => {
    const { bridge, child } = await pairedAndConnected();
    child.emit('close', 1, null);
    if (event === 'quit') await bridge.prepareLocalBridgeQuit();
    else await bridge.withLocalBridgesSignedOut(() => undefined);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(deps.fork).toHaveBeenCalledOnce();
    expect(bridge.localBridgeMenuItems()[0].label).toBe('Project (xxxxxx) · Disconnected');
  });


  test('why a worker stopped is kept in a rotating log on disk — its diagnostics, exit and restart — and never its key or the login', async () => {
    const { child, state } = await pairedAndConnected();
    expect(deps.fork.mock.calls[0][2]).toEqual(expect.objectContaining({ stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }));
    const { privateKey } = JSON.parse(state.saved());

    child.stderr.write('[env connect] connect failed: getaddrinfo ENOTFOUND pagespace.test\n[env connect] disconn');
    child.stderr.write('ected (1006)\n');
    await vi.advanceTimersByTimeAsync(0);
    child.emit('close', 1, null);
    await vi.advanceTimersByTimeAsync(1_000);

    const log = await readFile(join(deps.basePath, 'local-bridge.log'), 'utf8');
    expect(log).toContain('connect failed: getaddrinfo ENOTFOUND pagespace.test');
    expect(log).toContain('disconnected (1006)');
    expect(log).toMatch(/xxxxxx.*connected/);
    expect(log).toMatch(/xxxxxx.*exited \(code 1, signal none\); restarting in 1000 ms/);
    expect(log).toMatch(/xxxxxx.*worker started/);
    expect(log).not.toContain(privateKey);
    expect(log).not.toContain('host-session');
  });

  test.each([
    ['revoked', 'revoked'],
    ['superseded', 'superseded'],
  ])('a worker that stops for good says why in the log (%s)', async (status, reason) => {
    const { child } = await pairedAndConnected();
    child.emit('message', status);
    child.emit('close', 1, null);
    await vi.advanceTimersByTimeAsync(0);
    const log = await readFile(join(deps.basePath, 'local-bridge.log'), 'utf8');
    expect(log).toMatch(new RegExp(`xxxxxx.*${reason}`));
    expect(log).not.toMatch(/restarting in/);
  });


  test('a login that expires on its own leaves the running worker connected', async () => {
    const { bridge, child } = await pairedAndConnected();
    await bridge.withLocalBridgeLoginEnded(() => undefined);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(child.kill).not.toHaveBeenCalled();
    expect(bridge.localBridgeMenuItems()[0].label).toBe('Project (xxxxxx) · Connected');
  });

  test('a login that expires while a restart is waiting keeps the restart', async () => {
    const { child } = await pairedAndConnected();
    child.emit('close', 1, null);
    const bridge = await loadBridge();
    await bridge.withLocalBridgeLoginEnded(() => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deps.fork).toHaveBeenCalledTimes(2);
  });

  test('a login that expires abandons what needed it: an open consent dialog is aborted', async () => {
    const { bridge, state } = await pairedAndConnected();
    // A pairing made before levels, reconnecting: its owner is asked for a level, with the login.
    menuAction(bridge, 'Disconnect');
    await vi.waitFor(() => {
      const submenu = bridge.localBridgeMenuItems()[0].submenu;
      expect(Array.isArray(submenu) && submenu.find((entry) => entry.label === 'Reconnect')?.enabled).toBe(true);
    });
    const { accessLevel: _level, ...older } = JSON.parse(state.saved());
    state.replace(older);
    deps.fetch.mockImplementation(async () => Response.json({ enrolled: true, accessLevel: null }));
    let answer: (raw: string | null) => void = () => {};
    deps.consent.mockImplementationOnce(() => new Promise<string | null>((resolve) => { answer = resolve; }));
    menuAction(bridge, 'Reconnect');
    await vi.waitFor(() => expect(deps.consent).toHaveBeenCalledTimes(2));

    await bridge.withLocalBridgeLoginEnded(() => undefined);
    answer(JSON.stringify({ accessLevel: 'full_access' }));
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    // The answer reached after the login ended changes nothing and starts nothing.
    expect(deps.fork).toHaveBeenCalledOnce();
    expect(JSON.parse(state.saved())).not.toHaveProperty('accessLevel');
  });

});

describe('Starting with the app — a computer left connected comes back when Desktop starts again', () => {
  const marker = () => join(deps.basePath, 'local-environments', `${envId}.keep-connected`);
  const marked = () => access(marker()).then(() => true, () => false);
  const label = (bridge: Awaited<ReturnType<typeof loadBridge>>) => bridge.localBridgeMenuItems()[0].label;

  async function paired() {
    const state = connectedWorker();
    const bridge = await loadBridge();
    expect(await bridge.pairLocalBridge(requestId)).toBe(true);
    const child = deps.fork.mock.results[0].value;
    child.emit('message', 'connected');
    return { bridge, state, child };
  }

  /** The app started again: a new main process over the same files and key, with nobody signed in. */
  async function appStartsAgain() {
    vi.resetModules();
    deps.fork.mockClear();
    deps.fetch.mockReset();
    deps.message.mockClear();
    deps.consent.mockClear();
    deps.getSession.mockResolvedValue(null);
    deps.getCookies.mockResolvedValue([]);
    const bridge = await loadBridge();
    await bridge.initializeLocalBridges(() => {});
    return bridge;
  }
  /** The owner is signed in again, and PageSpace knows the computer. */
  function signedIn() {
    deps.getSession.mockResolvedValue({ origin: 'https://pagespace.test', sessionToken: 'host-session' });
    deps.getCookies.mockResolvedValue([{ value: 'host-session', hostOnly: true, httpOnly: true }]);
    deps.fetch.mockImplementation(async () => Response.json({ enrolled: true, accessLevel: 'ask_me' }));
  }
  /** Long enough for a start that is going to happen to have happened. */
  const realSetTimeout = setTimeout;
  const settle = () => new Promise((resolve) => realSetTimeout(resolve, 50));

  test.each(['quit, update or reboot', 'crash'])('after a %s it starts by itself with the saved machine key: no login, no dialog', async (how) => {
    const { bridge: before, child } = await paired();
    if (!how.startsWith('crash')) await before.prepareLocalBridgeQuit();

    const bridge = await appStartsAgain();
    await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledOnce());

    const launch = deps.fork.mock.results[0].value.send.mock.calls[0][0];
    expect(launch.credential.privateKey).toBe(child.send.mock.calls[0][0].credential.privateKey);
    expect(deps.fetch).not.toHaveBeenCalled();
    expect(deps.message).not.toHaveBeenCalled();
    expect(deps.consent).not.toHaveBeenCalled();
    expect(label(bridge)).toBe('Project (xxxxxx) · Reconnecting');
    deps.fork.mock.results[0].value.emit('message', 'connected');
    expect(label(bridge)).toBe('Project (xxxxxx) · Connected');
  });

  test.each([
    ['Disconnect', async (bridge: Awaited<ReturnType<typeof loadBridge>>) => { menuAction(bridge, 'Disconnect'); await vi.waitFor(async () => expect(await marked()).toBe(false)); }],
    ['a sign-out', (bridge: Awaited<ReturnType<typeof loadBridge>>) => bridge.withLocalBridgesSignedOut(() => undefined)],
    ['another connection taking over', async () => { deps.fork.mock.results[0].value.emit('message', 'superseded'); await vi.waitFor(async () => expect(await marked()).toBe(false)); }],
  ])('after %s it stays off at the next start, until the person chooses Reconnect', async (_how, end) => {
    const { bridge: before } = await paired();
    expect(await marked()).toBe(true);
    await end(before);
    await before.prepareLocalBridgeQuit();

    const bridge = await appStartsAgain();
    await settle();
    expect(deps.fork).not.toHaveBeenCalled();
    expect(label(bridge)).toBe('Project (xxxxxx) · Disconnected');

    deps.getSession.mockResolvedValue({ origin: 'https://pagespace.test', sessionToken: 'host-session' });
    deps.getCookies.mockResolvedValue([{ value: 'host-session', hostOnly: true, httpOnly: true }]);
    deps.fetch.mockImplementation(async () => Response.json({ enrolled: true, accessLevel: 'ask_me' }));
    menuAction(bridge, 'Reconnect');
    await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledOnce());
    await vi.waitFor(async () => expect(await marked()).toBe(true));
  });

  test('a removed computer leaves nothing that could start it', async () => {
    const { child } = await paired();
    child.emit('message', 'revoked');
    await vi.waitFor(() => expect(deps.keychain.mock.calls.some(([action]) => action === 'delete')).toBe(true));
    expect(await marked()).toBe(false);
  });

  test('the sign-out is recorded before the workers are waited for: an app killed meanwhile still stays off', async () => {
    const { bridge, child } = await paired();
    child.kill.mockImplementation(() => true); // a worker that takes its time
    const done = bridge.withLocalBridgesSignedOut(() => undefined);
    await vi.waitFor(async () => expect(await marked()).toBe(false));
    child.emit('close', 0, null);
    await done;
  });

  test('a login that expires while the app is closed or starting changes nothing', async () => {
    const { bridge: before } = await paired();
    await before.withLocalBridgeLoginEnded(() => undefined);
    await before.prepareLocalBridgeQuit();
    let release: () => void = () => {};
    const read = deps.keychain.getMockImplementation()!;
    deps.keychain.mockImplementation(async (action: string, ...rest: unknown[]) => {
      if (action === 'read') await new Promise<void>((resolve) => { release = resolve; });
      return read(action, ...rest);
    });
    const bridge = await appStartsAgain();
    await bridge.withLocalBridgeLoginEnded(() => undefined);
    release();
    await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledOnce());
  });

  test('a sign-out while the key is still being read wins', async () => {
    const { bridge: before } = await paired();
    await before.prepareLocalBridgeQuit();
    let release: () => void = () => {};
    const read = deps.keychain.getMockImplementation()!;
    deps.keychain.mockImplementation(async (action: string, ...rest: unknown[]) => {
      if (action === 'read') await new Promise<void>((resolve) => { release = resolve; });
      return read(action, ...rest);
    });
    const bridge = await appStartsAgain();
    await vi.waitFor(() => expect(label(bridge)).toContain('Reconnecting'));
    await bridge.withLocalBridgesSignedOut(() => undefined);
    release();
    await settle();
    expect(deps.fork).not.toHaveBeenCalled();
    expect(await marked()).toBe(false);
  });

  test.each([
    ['made before access levels: its owner is asked at Reconnect', { accessLevel: undefined }],
    ['for another deployment', { origin: 'https://elsewhere.test' }],
  ])('a pairing %s is not started', async (_why, change) => {
    const { bridge: before, state } = await paired();
    await before.prepareLocalBridgeQuit();
    state.replace({ ...JSON.parse(state.saved()), ...change });
    const bridge = await appStartsAgain();
    await settle();
    expect(deps.fork).not.toHaveBeenCalled();
    expect(deps.consent).not.toHaveBeenCalled();
    expect(label(bridge)).toBe('Project (xxxxxx) · Disconnected');
  });

  test('a computer paired by an earlier version, whose last choice is not known, waits for one Reconnect', async () => {
    const { bridge: before } = await paired();
    await before.prepareLocalBridgeQuit();
    await rm(marker());
    await appStartsAgain();
    await settle();
    expect(deps.fork).not.toHaveBeenCalled();
  });

  test('a key that cannot be read is never given up on: tried now and then without asking again, and at once when the computer wakes or is unlocked', async () => {
    const { bridge: before, state } = await paired();
    await before.prepareLocalBridgeQuit();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const read = deps.keychain.getMockImplementation()!;
    deps.keychain.mockClear();
    deps.keychain.mockImplementation(async () => { throw new Error('locked'); });
    const reads = () => deps.keychain.mock.calls.map(([action]) => action);
    const bridge = await appStartsAgain();
    await vi.waitFor(() => expect(label(bridge)).toBe('Project (xxxxxx) · Waiting for Keychain'));
    // Only the start itself may ask the person to unlock it.
    expect(reads()).toEqual(['read']);
    for (let time = 2; time <= 12; time += 1) {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(() => expect(reads()).toHaveLength(time));
      await settle();
    }
    expect(new Set(reads().slice(1))).toEqual(new Set(['read-quiet']));
    expect(label(bridge)).toBe('Project (xxxxxx) · Waiting for Keychain');
    expect(deps.fork).not.toHaveBeenCalled();
    expect(deps.message).not.toHaveBeenCalled();

    deps.keychain.mockImplementation(read);
    bridge.retryUnreadableBridgeKeys();
    await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledOnce());
    expect(label(bridge)).toBe('Project (xxxxxx) · Reconnecting');
    const log = await readFile(join(deps.basePath, 'local-bridge.log'), 'utf8');
    expect(log).toMatch(/device key.*trying again/);
    expect(log).not.toContain(JSON.parse(state.saved()).privateKey);
  });

  test('a computer waiting for its key can be turned off, or reconnected by its owner, who may be asked', async () => {
    const { bridge: before } = await paired();
    await before.prepareLocalBridgeQuit();
    const read = deps.keychain.getMockImplementation()!;
    deps.keychain.mockImplementation(async () => { throw new Error('locked'); });
    const bridge = await appStartsAgain();
    await vi.waitFor(() => expect(label(bridge)).toContain('Waiting for Keychain'));
    signedIn();
    deps.keychain.mockClear();
    menuAction(bridge, 'Reconnect');
    await vi.waitFor(() => expect(deps.message).toHaveBeenCalledOnce());
    expect(deps.keychain.mock.calls[0][0]).toBe('read');
    // It failed again: still not given up on.
    await vi.waitFor(() => expect(label(bridge)).toContain('Waiting for Keychain'));

    deps.keychain.mockImplementation(read);
    menuAction(bridge, 'Reconnect');
    await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledOnce());
  });

  test('a stopped computer keeps no waiting state: a Reconnect that fails later starts nothing afterwards', async () => {
    const { bridge: before } = await paired();
    await before.prepareLocalBridgeQuit();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    deps.macRootId.mockResolvedValue(null);
    const bridge = await appStartsAgain();
    await vi.waitFor(() => expect(label(bridge)).toContain('Folder not found'));
    // The retry is looking at the folder: its timer is gone.
    let look: (found: null) => void = () => {};
    deps.macRootId.mockClear();
    deps.macRootId.mockImplementationOnce(() => new Promise((resolve) => { look = resolve; }));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(deps.macRootId).toHaveBeenCalledOnce());
    await bridge.withLocalBridgesStopped(() => undefined);
    look(null);
    await vi.waitFor(() => expect(label(bridge)).toBe('Project (xxxxxx) · Disconnected'));

    deps.macRootId.mockRejectedValue(new Error('no helper here')); // Whatever starts now would start a worker.
    menuAction(bridge, 'Reconnect'); // Nobody is signed in.
    await vi.waitFor(() => expect(deps.message).toHaveBeenCalledOnce());
    await settle();
    expect(label(bridge)).toBe('Project (xxxxxx) · Disconnected');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await settle();
    expect(deps.fork).not.toHaveBeenCalled();
  });

  test('a worker that cannot be started when the app starts is tried again', async () => {
    const { bridge: before } = await paired();
    await before.prepareLocalBridgeQuit();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    deps.fork.mockImplementationOnce(() => { throw new Error('spawn EAGAIN'); });
    const bridge = await appStartsAgain();
    await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledOnce());
    await settle();
    expect(label(bridge)).toBe('Project (xxxxxx) · Reconnecting');
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledTimes(2));
  });

  describe('the choice to stay off is not lost silently', () => {
    const stayOff = () => join(deps.basePath, 'local-environments', `${envId}.stay-off`);
    /** `rm` refuses a directory: the record cannot be removed. */
    async function blockRemoval() {
      await rm(marker());
      await mkdir(marker());
    }
    const ends = [
      ['Disconnect', async (bridge: Awaited<ReturnType<typeof loadBridge>>) => { menuAction(bridge, 'Disconnect'); }],
      ['a sign-out', async (bridge: Awaited<ReturnType<typeof loadBridge>>) => { await bridge.withLocalBridgesSignedOut(() => undefined); }],
    ] as const;

    test.each(ends)('after %s whose record cannot be removed, a second record keeps it off until Reconnect', async (_how, end) => {
      const { bridge: before } = await paired();
      await blockRemoval();
      deps.message.mockClear();
      await end(before);
      await vi.waitFor(() => access(stayOff()));
      await before.prepareLocalBridgeQuit();
      expect(deps.message).not.toHaveBeenCalled();

      const bridge = await appStartsAgain();
      await settle();
      expect(deps.fork).not.toHaveBeenCalled();

      await rm(marker(), { recursive: true });
      signedIn();
      menuAction(bridge, 'Reconnect');
      await vi.waitFor(async () => expect(await marked()).toBe(true));
      await expect(access(stayOff())).rejects.toThrow();
    });

    test.each(ends)('after %s that cannot be recorded at all, the person is told', async (_how, end) => {
      const { bridge } = await paired();
      await blockRemoval();
      await mkdir(stayOff());
      deps.message.mockClear();
      await end(bridge);
      await vi.waitFor(() => expect(deps.message).toHaveBeenCalledOnce(), { timeout: 4_000 });
      expect(deps.message.mock.calls[0][0].message).toMatch(/could not save/i);
    });

    test('a list of computers that cannot be read is a failure too; one that was never made is not', async () => {
      const { bridge } = await paired();
      const dir = join(deps.basePath, 'local-environments');
      deps.message.mockClear();
      await rm(dir, { recursive: true });
      await bridge.withLocalBridgesSignedOut(() => undefined);
      expect(deps.message).not.toHaveBeenCalled();
      await writeFile(dir, '');
      await bridge.withLocalBridgesSignedOut(() => undefined);
      await vi.waitFor(() => expect(deps.message).toHaveBeenCalledOnce());
    });
  });

  test('a sign-out that is only beginning is already recorded: the app ended before it finishes stays off', async () => {
    const { bridge, child } = await paired();
    await bridge.recordLocalBridgesSignedOut();
    expect(await marked()).toBe(false);
    expect(child.kill).not.toHaveBeenCalled();
  });

  describe('macOS: the approved folder is known by its volume, not by a number that changes with every mount', () => {
    const VOLUME = '25FDEDF5-0961-4081-A1AB-D55CB7EF736F';
    const OTHER = 'A85F6A53-0000-4000-8000-000000000001';
    async function onDisk(change: { device?: string; inode?: string; volume?: string } = {}) {
      const info = await stat(deps.basePath, { bigint: true });
      deps.macRootId.mockResolvedValue({ device: String(info.dev), inode: String(info.ino), volume: VOLUME, ...change });
    }
    const launch = () => deps.fork.mock.results[0].value.send.mock.calls[0][0];

    test('a new pairing saves the volume', async () => {
      await onDisk();
      const { state } = await paired();
      expect(JSON.parse(state.saved()).rootVolume).toBe(VOLUME);
      expect(launch().rootVolume).toBe(VOLUME);
    });

    test('the same volume mounted under another number is the approved folder', async () => {
      await onDisk();
      const { bridge: before } = await paired();
      await before.prepareLocalBridgeQuit();
      await onDisk({ device: '99' });
      await appStartsAgain();
      await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledOnce());
      expect(launch()).toMatchObject({ rootVolume: VOLUME });
      expect(deps.message).not.toHaveBeenCalled();
    });

    test('an earlier pairing gets its volume saved while the old check still matches', async () => {
      const { bridge: before, state } = await paired();
      expect(JSON.parse(state.saved())).not.toHaveProperty('rootVolume');
      await before.prepareLocalBridgeQuit();
      await onDisk();
      await appStartsAgain();
      await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledOnce());
      expect(JSON.parse(state.saved()).rootVolume).toBe(VOLUME);
      expect(launch().rootVolume).toBe(VOLUME);
    });

    test('a volume without an id keeps the old check', async () => {
      await onDisk({ volume: undefined });
      const { bridge: before, state } = await paired();
      await before.prepareLocalBridgeQuit();
      await appStartsAgain();
      await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledOnce());
      expect(JSON.parse(state.saved())).not.toHaveProperty('rootVolume');
    });

    test.each([
      ['another volume under the same number', true, { volume: OTHER }],
      ['an earlier pairing whose number no longer matches', false, { device: '99' }],
      ['another folder on the same volume', true, { inode: '7' }],
    ])('%s is not started; Reconnect asks its owner, and saves the new identity without a new pairing', async (_case, knowsVolume, change) => {
      if (knowsVolume) await onDisk();
      const { bridge: before, state } = await paired();
      await before.prepareLocalBridgeQuit();
      const saved = state.saved();
      await onDisk(change);
      const bridge = await appStartsAgain();
      await vi.waitFor(() => expect(label(bridge)).toBe('Project (xxxxxx) · Folder changed'));
      expect(deps.fork).not.toHaveBeenCalled();
      expect(state.saved()).toBe(saved);

      signedIn();
      deps.message.mockResolvedValueOnce({ response: 1 }); // Cancel
      menuAction(bridge, 'Reconnect');
      await vi.waitFor(() => expect(deps.message).toHaveBeenCalledOnce());
      await settle();
      expect(deps.message.mock.calls[0][0]).toMatchObject({ defaultId: 1, cancelId: 1, detail: expect.stringContaining(JSON.parse(saved).root) });
      expect(deps.fork).not.toHaveBeenCalled();
      expect(state.saved()).toBe(saved);
      expect(label(bridge)).toBe('Project (xxxxxx) · Folder changed');

      deps.message.mockResolvedValueOnce({ response: 0 });
      menuAction(bridge, 'Reconnect');
      await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledOnce());
      const { device, inode, volume } = await deps.macRootId();
      expect(JSON.parse(state.saved())).toEqual({ ...JSON.parse(saved), rootDevice: device, rootInode: inode, rootVolume: volume });
      expect(launch()).toMatchObject({ rootVolume: volume, rootInode: inode });
      expect(deps.fetch.mock.calls.every(([, init]) => JSON.parse(String(init.body)).action === 'status')).toBe(true);
    });

    test('a folder that is not there is waited for', async () => {
      await onDisk();
      const { bridge: before } = await paired();
      await before.prepareLocalBridgeQuit();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      deps.macRootId.mockResolvedValue(null);
      const bridge = await appStartsAgain();
      await vi.waitFor(() => expect(label(bridge)).toBe('Project (xxxxxx) · Folder not found'));
      await onDisk({ device: '99' });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledOnce());

      // Found: from here only the connection is missing, and a restart takes the normal delay.
      expect(label(bridge)).toBe('Project (xxxxxx) · Reconnecting');
      deps.fork.mock.results[0].value.emit('close', 1, null);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(deps.fork).toHaveBeenCalledTimes(2);
    });
  });

  test('Windows: a different folder at the same path is not the approved one, however it got there', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const approved = '9'.repeat(48);
    deps.rootId.mockResolvedValue(approved);
    deps.encryptionAvailable.mockReturnValue(true);
    deps.encrypt.mockReturnValue(Buffer.from('encrypted mock record'));
    deps.decrypt.mockImplementation(() => deps.encrypt.mock.calls[0][0]);
    deps.message.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 });
    const { worker } = connectedWorker();
    deps.fork.mockImplementation(() => {
      const forked = worker();
      // Windows ends a worker by closing its channel.
      return Object.assign(forked, { connected: true, disconnect: vi.fn(() => { queueMicrotask(() => forked.emit('close')); }) });
    });
    const bridge = await loadBridge();
    expect(await bridge.pairLocalBridge(requestId)).toBe(true);
    const child = deps.fork.mock.results[0].value;

    deps.rootId.mockResolvedValue('8'.repeat(48));
    deps.rootId.mockClear();
    child.emit('message', 'folder_unavailable');
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(deps.rootId).toHaveBeenCalledOnce());
    await settle();
    expect(deps.fork).toHaveBeenCalledOnce();
    expect(label(bridge)).toBe('Project (xxxxxx) · Folder not found');

    deps.rootId.mockResolvedValue(approved);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledTimes(2));
  });

  test('a folder that is away is waited for: said once, tried every minute, and connected when it is back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { bridge, child } = await paired();
    deps.message.mockClear();
    child.emit('message', 'folder_unavailable');
    await vi.waitFor(() => expect(label(bridge)).toBe('Project (xxxxxx) · Folder not found'));
    for (let minute = 2; minute <= 3; minute += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledTimes(minute));
      const next = deps.fork.mock.results[minute - 1].value;
      next.emit('message', 'folder_unavailable');
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(deps.message).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(deps.fork).toHaveBeenCalledTimes(4));
    deps.fork.mock.results[3].value.emit('message', 'connected');
    expect(label(bridge)).toBe('Project (xxxxxx) · Connected');
  });
});
