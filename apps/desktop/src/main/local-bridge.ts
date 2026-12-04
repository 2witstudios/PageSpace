import { app, dialog, session, shell, type MessageBoxOptions, type MenuItemConstructorOptions } from 'electron';
import { fork, type ChildProcess } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { realpath as realpathCallback } from 'node:fs';
import { promisify } from 'node:util';
import { mkdir, readdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { hostname, release } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  DESKTOP_PAIRING_POLL_GRACE_MS, desktopPairingDecision, desktopPairingDetails, desktopPairingId, desktopPairingProof,
  desktopPairingStart, desktopPairingSurfaces, desktopPermissions, desktopPolicyOps, type DesktopPairingSurface,
} from '@pagespace/lib/env-bridge/desktop-pairing';
import { withPairingDeadline } from '@pagespace/lib/env-bridge/desktop-pairing-client';
import { APP_IDENTITY } from '../shared/current-app-identity';
import { getAppOrigin } from './app-url';
import { getOrLoadSession } from './auth-session';
import { bridgeConsent, bridgeKeychain, localBridgeNativeExecutable, stopNativeBridgeTools, windowsBridgeRootId } from './local-bridge-native';
import { reviewBridgePermissions } from './local-bridge-permission-dialog';
import { windowsBridgeConsent, windowsBridgeKey } from './local-bridge-windows';
import { logger } from './logger';
import { SESSION_COOKIE_NAME } from './session-cookie';
import { isQuitting, mainWindow, setIsQuitting } from './state';

const windowsRealpath = promisify(realpathCallback.native);
const ENROLLMENT_DIR = 'local-environments';
const envIdSchema = z.string().regex(/^[a-z0-9]{24}$/);
const savedPairing = desktopPairingDetails.extend({
  requestId: desktopPairingId,
  machineName: z.string().min(1).max(64),
  machinePublicKey: z.string().min(1),
  privateKey: z.string().min(1),
  permissions: desktopPermissions,
  // The original permissions are part of the signed pairing proof.
  localPermissions: desktopPermissions.optional(),
  root: z.string().min(1),
  rootDevice: z.string(),
  rootInode: z.string(),
  windowsRootId: z.string().regex(/^[0-9a-f]{48}$/).optional(),
});
type SavedPairing = z.infer<typeof savedPairing>;
type Status = 'Connected' | 'Reconnecting' | 'Disconnected';
type Journal = { label: string; envId: string };
type Running = { child: ChildProcess; status: Status; timer: ReturnType<typeof setInterval> };

const journals = new Map<string, Journal>();
const running = new Map<string, Running>();
const starting = new Set<string>();
const stopping = new Map<string, Promise<void>>();
const removing = new Set<string>();
let generation = 0;
let suspensions = 0;
let pairingInProgress = false;
let permissionDialog: AbortController | undefined;
let editingPermissions: string | undefined;
let permissionSave: Promise<unknown> | undefined;
let issuingPairing = false;
let pendingPairing: { driveId: string; origin: string; generation: number; deadline: number; userCode: string } | undefined;
let updateMenu = () => {};
let quitShutdown: Promise<void> | undefined;
export let localBridgeQuitReady = false;

class PairingError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export function supportsLocalBridge() {
  const [major = 0, minor = 0] = release().split('.').map(Number);
  return APP_IDENTITY.variant === 'pagespace' && (process.platform === 'win32' ||
    (process.platform === 'darwin' && (major > 24 || (major === 24 && minor >= 4))));
}

function bridgeKey(action: 'read' | 'write' | 'update' | 'delete', envId: string, data?: string) {
  return process.platform === 'win32'
    ? windowsBridgeKey(action, journalPath(envId), data)
    : bridgeKeychain(action, envId, data);
}

function journalPath(envId: string) {
  return join(app.getPath('userData'), ENROLLMENT_DIR, envId);
}

function message(options: MessageBoxOptions) {
  const window = mainWindow;
  return window && !window.isDestroyed() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
}

function showError(error: unknown) {
  if (isQuitting || suspensions > 0) return;
  const detail = error instanceof PairingError ? error.message
    : process.platform === 'win32'
      ? 'Check your network and Windows encrypted storage. If you already allowed the connection, choose Reconnect from the PageSpace system tray icon.'
      : 'Check your network and macOS Keychain. If you already allowed the connection, choose Reconnect from the PageSpace menu bar.';
  void message({ type: 'warning', message: 'Could not connect this computer', detail });
}

async function callPairing(origin: string, body: Record<string, unknown>) {
  const url = new URL(getAppOrigin());
  if (url.origin !== origin || (url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new PairingError('Open Desktop on the PageSpace deployment that issued this request.', 403);
  }
  const endpoint = new URL('/api/env-bridge/desktop-pairing', url);
  // The window's host-only cookie ties this credential to the deployment that signed in.
  const cookies = await session.defaultSession.cookies.get({ url: endpoint.href, name: SESSION_COOKIE_NAME });
  const credential = cookies.find((cookie) => cookie.hostOnly && cookie.httpOnly);
  const auth = await getOrLoadSession();
  if (!credential?.value || credential.value !== auth?.sessionToken) {
    throw new PairingError('Sign in to PageSpace Desktop with the account that started pairing.', 401);
  }
  if (getAppOrigin() !== origin) throw new PairingError('Open Desktop on the PageSpace deployment that issued this request.', 403);
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential.value}`, Origin: origin },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const parsed = z.object({ error: z.string().max(500) }).safeParse(data);
    throw new PairingError(parsed.success ? parsed.data.error : 'PageSpace refused this request.', response.status);
  }
  return data;
}

function localMachineName() {
  return (hostname().split('.')[0].trim() || (process.platform === 'win32' ? 'This PC' : 'This Mac')).slice(0, 64);
}

export async function startLocalBridgePairing(driveId: string, surface: DesktopPairingSurface) {
  if (isQuitting || suspensions > 0 || pairingInProgress || editingPermissions || issuingPairing) return false;
  const origin = getAppOrigin();
  const existing = pendingPairing;
  if (existing?.generation === generation && existing.origin === origin && existing.deadline > Date.now()) {
    return existing.driveId === driveId ? openPairingBrowser(origin, surface, existing.userCode) : false;
  }
  const expectedGeneration = generation;
  const machineName = localMachineName();
  issuingPairing = true;
  let codes: ReturnType<typeof desktopPairingStart.parse>;
  try {
    codes = desktopPairingStart.parse(await callPairing(origin, { action: 'start', driveId, machineName }));
  } finally {
    issuingPairing = false;
  }
  if (generation !== expectedGeneration || isQuitting) return false;
  const { userCode, deviceCode, expiresAt } = codes;
  const attempt = { driveId, origin, generation: expectedGeneration, userCode, deadline: Date.parse(expiresAt) + DESKTOP_PAIRING_POLL_GRACE_MS };
  pendingPairing = attempt;
  const current = () => pendingPairing === attempt && generation === expectedGeneration && !isQuitting;

  async function poll() {
    if (!current()) return;
    if (Date.now() >= attempt.deadline) {
      pendingPairing = undefined;
      showError(new PairingError('The pairing code expired. Start again from Connect this computer.', 410));
      return;
    }
    try {
      const { status } = desktopPairingDecision.parse(await callPairing(origin, { action: 'poll', userCode, deviceCode }));
      if (!current()) return;
      if (status === 'pending' || pairingInProgress || editingPermissions) {
        setTimeout(() => void poll(), 4_000).unref();
        return;
      }
      pendingPairing = undefined;
      if (status === 'approved') {
        app.focus({ steal: true });
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          mainWindow.focus();
        }
        await pairLocalBridge(deviceCode);
      } else {
        showError(new PairingError('Pairing was declined. Start again from Connect this computer to retry.', 403));
      }
    } catch (error) {
      if (!current()) return;
      if (error instanceof PairingError && [401, 403, 410].includes(error.status)) {
        pendingPairing = undefined;
        showError(error);
      } else {
        setTimeout(() => void poll(), 4_000).unref();
      }
    }
  }
  setTimeout(() => void poll(), 4_000).unref();
  return openPairingBrowser(origin, surface, userCode);
}

async function openPairingBrowser(origin: string, surface: DesktopPairingSurface, userCode: string) {
  const url = new URL(`${desktopPairingSurfaces[surface]}/${userCode}`, origin);
  const opened = await withPairingDeadline(() => shell.openExternal(url.href), 5_000).then(() => true, () => false);
  return { userCode, url: url.href, opened };
}

const enrollmentStatus = ({ origin, ownerId, driveId, envId }: SavedPairing) =>
  callPairing(origin, { action: 'status', ownerId, driveId, envId });

async function removeEnrollment(envId: string) {
  if (removing.has(envId)) return;
  removing.add(envId);
  if (editingPermissions === envId) permissionDialog?.abort();
  try {
    await stopBridge(envId);
    if (editingPermissions === envId) await permissionSave?.catch(() => undefined);
    await bridgeKey('delete', envId);
    await unlink(journalPath(envId)).catch(() => undefined);
    journals.delete(envId);
  } catch {
    // The operating system can refuse key deletion. The revoked server enrollment remains unusable.
  } finally {
    removing.delete(envId);
    updateMenu();
  }
}

async function confirmEnrollment(pairing: SavedPairing, expectedGeneration: number, existingOnly: boolean) {
  const { envId, origin, requestId, machinePublicKey, machineName, permissions, privateKey } = pairing;
  // A lost final response is recovered with an authenticated, read-only
  // status check. The pairing request itself can never create twice.
  try {
    await enrollmentStatus(pairing);
    return;
  } catch (error) {
    if (error instanceof PairingError && error.status === 410) {
      await removeEnrollment(envId);
      throw error;
    }
    if (existingOnly || pairing.localPermissions || !(error instanceof PairingError) || error.status !== 404) throw error;
  }
  if (generation !== expectedGeneration) return;
  const key = createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'der', type: 'pkcs8' });
  const signature = sign(null, desktopPairingProof(pairing), key).toString('base64');
  await callPairing(origin, { action: 'finalize', requestId, machinePublicKey, machineName, permissions, signature })
    .catch(async (error: unknown) => {
      // Check the authoritative row before reporting a failure or discarding
      // the locally durable key. The original POST may already have committed.
      try {
        await enrollmentStatus(pairing);
      } catch (statusError) {
        if (error instanceof PairingError && error.status === 410 &&
          statusError instanceof PairingError && statusError.status === 404) await removeEnrollment(envId);
        throw error;
      }
    });
}

async function stopBridge(envId: string) {
  const pending = stopping.get(envId);
  if (pending) return pending;
  const active = running.get(envId);
  if (!active) return;
  running.delete(envId);
  clearInterval(active.timer);
  const exit = new Promise<void>((resolve) => {
    const deadline = setTimeout(() => active.child.kill('SIGKILL'), 5_000);
    active.child.once('close', () => { clearTimeout(deadline); resolve(); });
    // Windows signals terminate the process outright. Disconnect gives the worker
    // time to stop its terminals and in-flight commands before it exits.
    if (process.platform === 'win32') {
      if (active.child.connected) active.child.disconnect();
    } else {
      active.child.kill('SIGTERM');
    }
  });
  stopping.set(envId, exit);
  updateMenu();
  await exit;
  stopping.delete(envId);
  updateMenu();
}

export async function withLocalBridgesStopped<T>(action: () => T | Promise<T>): Promise<T> {
  generation += 1;
  permissionDialog?.abort();
  suspensions += 1;
  updateMenu();
  try {
    await Promise.all([...Array.from(running.keys(), stopBridge), ...stopping.values(), permissionSave?.catch(() => undefined)]);
    return await action();
  } finally {
    suspensions -= 1;
    updateMenu();
  }
}

export function prepareLocalBridgeQuit(): Promise<void> {
  if (quitShutdown) return quitShutdown;
  setIsQuitting(true);
  quitShutdown = Promise.allSettled([withLocalBridgesStopped(() => undefined), stopNativeBridgeTools()]).then((results) => {
    for (const result of results) {
      if (result.status === 'rejected') logger.error('Could not shut down a local bridge process', {});
    }
    localBridgeQuitReady = true;
  });
  return quitShutdown;
}

async function resumeBridge(envId: string, { existingOnly = false, permissionsSaved = false } = {}) {
  if (isQuitting || suspensions > 0 || running.has(envId) || starting.has(envId) || stopping.has(envId) || removing.has(envId)) return;
  const expectedGeneration = generation;
  starting.add(envId);
  updateMenu();
  try {
    const raw = await bridgeKey('read', envId);
    if (!raw) {
      await removeEnrollment(envId);
      throw new PairingError('The device key is missing. Start a new connection from PageSpace.', 404);
    }
    const pairing = savedPairing.parse(JSON.parse(raw));
    if (pairing.envId !== envId || generation !== expectedGeneration) return;
    if (process.platform === 'win32' &&
      (!pairing.windowsRootId || await windowsBridgeRootId(pairing.root) !== pairing.windowsRootId)) {
      throw new PairingError('The approved folder moved or was replaced. Connect again to choose a folder.', 409);
    }
    if (generation !== expectedGeneration) return;
    await confirmEnrollment(pairing, expectedGeneration, existingOnly);
    if (generation !== expectedGeneration) return;

    const path = journalPath(envId);
    const ops = desktopPolicyOps(pairing.localPermissions ?? pairing.permissions);

    const child = fork(join(app.getAppPath(), 'build', 'local-bridge', 'bridge.cjs'), [], {
      cwd: dirname(path),
      execPath: process.execPath,
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: {
        HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR,
        USER: process.env.USER, SHELL: process.env.SHELL, LANG: process.env.LANG,
        ...(process.platform === 'win32' && {
          ComSpec: process.env.ComSpec, SystemRoot: process.env.SystemRoot,
          USERPROFILE: process.env.USERPROFILE, TEMP: process.env.TEMP, TMP: process.env.TMP,
          PATHEXT: process.env.PATHEXT, ProgramFiles: process.env.ProgramFiles,
          'ProgramFiles(x86)': process.env['ProgramFiles(x86)'], LOCALAPPDATA: process.env.LOCALAPPDATA,
        }),
        ELECTRON_RUN_AS_NODE: '1',
        PAGESPACE_ENV_POLICY: `${path}.enrolled-policy`,
        PAGESPACE_ENV_APPROVALS: `${path}.approvals`,
        PAGESPACE_ENV_AUDIT_LOG: `${path}.audit`,
      },
    });
    let checking = false;
    const timer = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        await enrollmentStatus(pairing);
      } catch (error) {
        if (running.get(envId) === active && error instanceof PairingError && [401, 403, 404, 410].includes(error.status)) {
          if (error.status === 410) await removeEnrollment(envId);
          else await stopBridge(envId);
        }
      } finally {
        checking = false;
      }
    }, 30_000);
    const active: Running = { child, status: 'Reconnecting', timer };
    let awaitingEditedConnection = permissionsSaved;
    running.set(envId, active);
    child.on('message', (status: unknown) => {
      if (running.get(envId) !== active) return;
      if (status === 'connected' || status === 'reconnecting') {
        if (status === 'connected') awaitingEditedConnection = false;
        active.status = status === 'connected' ? 'Connected' : 'Reconnecting';
        updateMenu();
      }
      if (status === 'revoked') void removeEnrollment(envId);
      if (status === 'folder_unavailable') {
        void stopBridge(envId);
        showError(new PairingError('The approved folder moved or was replaced. Connect again to choose a folder.', 409));
      }
    });
    let reportedFailure = false;
    const showRestartFailure = () => {
      if (reportedFailure) return;
      reportedFailure = true;
      if (awaitingEditedConnection) showPermissionEditError(true);
      else showError(new PairingError('Choose Reconnect from the PageSpace menu to restart the local bridge.', 500));
    };
    child.on('error', () => {
      if (running.get(envId) === active) showRestartFailure();
    });
    child.once('close', () => {
      clearInterval(timer);
      if (running.get(envId) === active) {
        running.delete(envId);
        updateMenu();
        if (awaitingEditedConnection) showRestartFailure();
      }
    });
    child.send({
      host: pairing.origin, ownerId: pairing.ownerId, root: pairing.root, rootDevice: pairing.rootDevice, rootInode: pairing.rootInode,
      nativeHelper: localBridgeNativeExecutable(), windowsRootId: pairing.windowsRootId,
      operationLimit: { ops, checkpoint: false },
      credential: {
        kind: 'machine', envId, enrollmentId: pairing.enrollmentId, privateKey: pairing.privateKey,
        serverKeyId: pairing.serverKeyId, serverPublicKey: pairing.serverPublicKey,
        ownerApproval: pairing.ownerApproval, scopes: [], createdAt: new Date().toISOString(),
      },
    }, (error) => {
      if (error && running.get(envId) === active) {
        void stopBridge(envId);
        showRestartFailure();
      }
    });
  } finally {
    starting.delete(envId);
    updateMenu();
  }
}

function showPermissionEditError(saved: boolean, error?: unknown) {
  if (isQuitting || suspensions > 0) return;
  const location = process.platform === 'win32' ? 'system tray' : 'menu bar';
  const recovery = saved
    ? `Choose Reconnect from the PageSpace ${location} to use the saved permissions.`
    : `Open Edit permissions from the PageSpace ${location} to check the saved choices and try again.`;
  const detail = error instanceof PairingError ? `${error.message} ${recovery}` : recovery;
  void message({ type: 'warning', message: saved ? 'Permissions saved. Could not reconnect.' : 'Could not update Desktop permissions.', detail });
}

async function editBridgePermissions(envId: string) {
  if (isQuitting || suspensions > 0 || pairingInProgress || editingPermissions ||
    starting.has(envId) || stopping.has(envId) || removing.has(envId)) return;
  const journal = journals.get(envId);
  if (!journal) return;
  const expectedGeneration = generation;
  const controller = new AbortController();
  const isCurrent = () => !controller.signal.aborted && generation === expectedGeneration &&
    !isQuitting && journals.get(envId) === journal && !removing.has(envId);
  editingPermissions = envId;
  permissionDialog = controller;
  updateMenu();
  let saved = false;
  try {
    const raw = await bridgeKey('read', envId);
    if (!raw) throw new PairingError('This pairing is missing from encrypted storage.', 404);
    const pairing = savedPairing.parse(JSON.parse(raw));
    if (pairing.envId !== envId || !isCurrent()) return;
    await enrollmentStatus(pairing);
    if (!isCurrent()) return;
    const next = await reviewBridgePermissions(pairing, pairing.localPermissions ?? pairing.permissions, controller.signal);
    if (!next || !isCurrent()) return;
    // Revalidate the Desktop session and existing enrollment after native consent.
    await enrollmentStatus(pairing);
    if (!isCurrent()) return;
    const wasRunning = running.has(envId);
    // Retire the old worker before committing a new limit, including reductions.
    await stopBridge(envId);
    if (!isCurrent()) return;
    try {
      permissionSave = bridgeKey('update', envId, JSON.stringify({ ...pairing, localPermissions: next }));
      await permissionSave;
      saved = true;
    } catch (error) {
      if (wasRunning && isCurrent()) await resumeBridge(envId, { existingOnly: true }).catch(() => undefined);
      throw error;
    } finally {
      permissionSave = undefined;
    }
    if (isCurrent()) await resumeBridge(envId, { existingOnly: true, permissionsSaved: true });
  } catch (error) {
    if (isCurrent()) {
      logger.warn('Could not edit local bridge permissions', { stage: saved ? 'reconnect' : 'edit' });
      showPermissionEditError(saved, error);
    }
  } finally {
    permissionDialog = undefined;
    editingPermissions = undefined;
    updateMenu();
  }
}

export async function pairLocalBridge(requestId: unknown) {
  const id = desktopPairingId.safeParse(requestId);
  if (!id.success || pairingInProgress || editingPermissions || isQuitting || suspensions > 0) return false;
  pairingInProgress = true;
  const expectedGeneration = generation;
  try {
    await app.whenReady();
    if (generation !== expectedGeneration) return false;
    if (!supportsLocalBridge()) {
      throw new PairingError('Use PageSpace Desktop on Windows or macOS 15.4 or later, or choose Advanced setup with the PageSpace CLI.', 400);
    }
    const origin = getAppOrigin();
    const pairing = desktopPairingDetails.parse(await callPairing(origin, { action: 'inspect', requestId: id.data }));
    if (generation !== expectedGeneration || pairing.origin !== origin || !envIdSchema.safeParse(pairing.envId).success) return false;
    const path = journalPath(pairing.envId);
    const journal = { label: pairing.driveName, envId: pairing.envId };
    const existing = await readFile(path).then(() => true, () => false);
    if (existing) {
      const saved = await bridgeKey('read', pairing.envId);
      if (generation !== expectedGeneration) return false;
      if (saved) {
        journals.set(pairing.envId, journal);
        await resumeBridge(pairing.envId);
        return true;
      }
      await unlink(path);
    }
    if (generation !== expectedGeneration) return false;

    const options = { title: 'Choose a project folder', properties: ['openDirectory' as const] };
    const selection = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    if (generation !== expectedGeneration) return false;
    if (selection.canceled || !selection.filePaths[0]) {
      throw new PairingError('Folder selection was cancelled. Choose Connect this computer again to retry.', 400);
    }
    const windows = process.platform === 'win32';
    const root = await (windows ? windowsRealpath : realpath)(selection.filePaths[0]);
    if (root === '/') throw new PairingError('Choose a project folder within this disk.', 400);
    const rootInfo = await stat(root, { bigint: true });
    if (!rootInfo.isDirectory()) return false;
    const windowsRootId = windows ? await windowsBridgeRootId(root) : undefined;
    if (windows && !windowsRootId) {
      throw new PairingError('Choose a project folder on a local Windows drive.', 400);
    }
    if (generation !== expectedGeneration) return false;

    const details = { account: pairing.account, origin, drive: pairing.driveName, folder: root };
    const controller = new AbortController();
    permissionDialog = controller;
    const consent = windows ? await windowsBridgeConsent(details, controller.signal)
      : await bridgeConsent(details).then((raw) => raw && desktopPermissions.parse(JSON.parse(raw)));
    permissionDialog = undefined;
    if (generation !== expectedGeneration || getAppOrigin() !== origin) return false;
    if (!consent) {
      throw new PairingError('Permission review was cancelled. Choose Connect this computer again to retry.', 400);
    }
    const permissions = consent;

    const keys = generateKeyPairSync('ed25519');
    const saved: SavedPairing = {
      ...pairing, requestId: id.data, root, rootDevice: String(rootInfo.dev), rootInode: String(rootInfo.ino), permissions,
      ...(windowsRootId && { windowsRootId }),
      machineName: localMachineName(),
      privateKey: keys.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
      machinePublicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    };
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, JSON.stringify(journal), { mode: 0o600, flag: 'wx' });
    try {
      await bridgeKey('write', pairing.envId, JSON.stringify(saved));
      if (await bridgeKey('read', pairing.envId) !== JSON.stringify(saved)) {
        throw new PairingError('PageSpace could not verify its device key in encrypted storage.', 500);
      }
    } catch (error) {
      await removeEnrollment(pairing.envId);
      await unlink(path).catch(() => undefined);
      throw error;
    }
    journals.set(pairing.envId, journal);
    updateMenu();
    if (generation !== expectedGeneration) return false;
    await resumeBridge(pairing.envId);
    return true;
  } catch (error) {
    if (generation === expectedGeneration) showError(error);
    return false;
  } finally {
    permissionDialog = undefined;
    pairingInProgress = false;
  }
}

export async function initializeLocalBridges(onChange: () => void) {
  if (!supportsLocalBridge()) return;
  updateMenu = () => {
    try {
      onChange();
    } catch {
      logger.warn('Could not refresh the local bridge menu', {});
    }
  };
  const dir = dirname(journalPath('unused'));
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!envIdSchema.safeParse(name).success) continue;
    const raw = await readFile(journalPath(name), 'utf8').catch(() => '');
    const journal = z.object({ label: z.string().min(1), envId: envIdSchema }).safeParse(parseJournal(raw));
    if (journal.success && journal.data.envId === name) journals.set(name, journal.data);
  }
  updateMenu();
}

function parseJournal(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return null; }
}

export function localBridgeMenuItems(): MenuItemConstructorOptions[] {
  if (!supportsLocalBridge()) return [];
  if (!journals.size) return [{ label: 'Local environments · Disconnected', enabled: false }, { type: 'separator' }];
  return [...Array.from(journals.values(), ({ label, envId }) => {
    const active = running.get(envId);
    const busy = starting.has(envId) || stopping.has(envId) || removing.has(envId) || editingPermissions === envId;
    const canChange = !busy && !isQuitting && suspensions === 0;
    const status = active?.status ?? (starting.has(envId) ? 'Reconnecting' : 'Disconnected');
    return {
      label: `${label} (${envId.slice(-6)}) · ${status}`,
      submenu: [
        { label: 'Edit permissions…', enabled: canChange && !pairingInProgress && !editingPermissions, click: () => { void editBridgePermissions(envId); } },
        active
          ? { label: 'Disconnect', enabled: canChange, click: () => { if (editingPermissions !== envId) void stopBridge(envId); } }
          : { label: 'Reconnect', enabled: canChange, click: () => { if (editingPermissions !== envId) void resumeBridge(envId).catch(showError); } },
      ],
    };
  }), { type: 'separator' }];
}
