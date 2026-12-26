import { app, dialog, session, shell, type MessageBoxOptions, type MenuItemConstructorOptions } from 'electron';
import { fork, type ChildProcess } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { realpath as realpathCallback } from 'node:fs';
import { promisify } from 'node:util';
import { access, mkdir, readdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { hostname, release } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { accessLevelSchema, type AccessLevel } from '@pagespace/lib/env-bridge/access-level';
import {
  DESKTOP_PAIRING_POLL_GRACE_MS, desktopPairingDecision, desktopPairingDetails, desktopPairingId, desktopPairingProof,
  desktopPairingStart, desktopPairingLinks, desktopConsentContent, desktopPermissions, oneLine,
  type DesktopConsentDetails, type DesktopPairingSurface,
} from '@pagespace/lib/env-bridge/desktop-pairing';
import { withPairingDeadline } from '@pagespace/lib/env-bridge/desktop-pairing-client';
import { APP_IDENTITY } from '../shared/current-app-identity';
import { getAppOrigin } from './app-url';
import { getOrLoadSession } from './auth-session';
import { bridgeConsent, bridgeKeychain, localBridgeNativeExecutable, stopNativeBridgeTools, windowsBridgeRootId } from './local-bridge-native';
import { createBridgeLog, type BridgeLog } from './local-bridge-log';
import { createPermissionDialogs, parseDesktopConsent, windowsBridgeConsent, bridgeConsentDialog } from './local-bridge-permission-dialog';
import { windowsBridgeKey } from './local-bridge-windows';
import { logger } from './logger';
import { SESSION_COOKIE_NAME } from './session-cookie';
import { isQuitting, mainWindow, setIsQuitting } from './state';

const windowsRealpath = promisify(realpathCallback.native);
const ENROLLMENT_DIR = 'local-environments';
const KEEP_CONNECTED = '.keep-connected';
const envIdSchema = z.string().regex(/^[a-z0-9]{24}$/);
const savedPairing = desktopPairingDetails.extend({
  requestId: desktopPairingId,
  machineName: z.string().min(1).max(64),
  machinePublicKey: z.string().min(1),
  privateKey: z.string().min(1),
  // LEGACY (LEN-7): the three switches a Desktop build before access levels recorded. A pairing made
  // now writes none; an older one keeps its stored limit until its owner chooses a level, once.
  permissions: desktopPermissions.optional(),
  localPermissions: desktopPermissions.optional(),
  // LEN-10: the one choice a pairing made now records. Absent on a legacy pairing until its owner chooses.
  accessLevel: accessLevelSchema.optional(),
  root: z.string().min(1),
  rootDevice: z.string(),
  rootInode: z.string(),
  windowsRootId: z.string().regex(/^[0-9a-f]{48}$/).optional(),
});
type SavedPairing = z.infer<typeof savedPairing>;
// `accessLevel` is optional so a server that predates it still answers a status check (it then reads as none).
// `account` comes with an answer that has no level: the readable email for the dialog that asks for one.
const enrollmentStatusSchema = z.object({
  enrolled: z.literal(true), accessLevel: accessLevelSchema.nullable().optional(), account: z.string().min(1).optional(),
});
type Status = 'Connected' | 'Reconnecting' | 'Disconnected';
type Journal = { label: string; envId: string };
type Running = { child: ChildProcess; status: Status };

const journals = new Map<string, Journal>();
const running = new Map<string, Running>();
const starting = new Set<string>();
const stopping = new Map<string, Promise<void>>();
const removing = new Set<string>();
/** Workers waiting to be restarted after exiting on their own, and how many times in a row each has failed. */
const restarts = new Map<string, ReturnType<typeof setTimeout>>();
const failures = new Map<string, number>();
const RESTART_INITIAL_MS = 1_000;
const RESTART_MAX_MS = 60_000;
/** Connected this long, a worker counts as healthy: its exit restarts at the shortest delay. */
const RESTART_STABLE_MS = 60_000;
/** A key that cannot be read this many times in a row at a start (a locked or refused keychain) is left alone: each try may prompt. */
const KEY_READ_ATTEMPTS = 5;
/** Computers whose approved folder is not there right now (a disk that is not mounted, a folder moved away). */
const folderMissing = new Set<string>();
let bridgeLogFile: BridgeLog | undefined;

/** One line in the bridge's log on disk (rotated and redacted there), tagged with the computer it is about. */
function bridgeLog(envId: string, line: string) {
  bridgeLogFile ??= createBridgeLog({ dir: app.getPath('logs') });
  bridgeLogFile.write(`[env ${envId.slice(-6)}] ${line}`);
}
let generation = 0;
/** Counts every sign-out, deployment change and quit, but not a login that ended on its own: a start with the machine key must survive that. */
let stops = 0;
let suspensions = 0;
let pairingInProgress = false;
/** The consent dialogs that can be open, per computer, so a removal, sign-out or quit can abandon their result. */
const permissionDialogs = createPermissionDialogs();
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

/**
 * THE PERSON'S CHOICE, REMEMBERED. This empty file means "left connected": it
 * is written when a computer connects at its owner's wish, and removed by
 * Disconnect, a sign-out, a removal or another connection taking over. Only a
 * computer that has it starts with the app; a missing file starts nothing. A
 * quit, an update and a crash leave it as it is.
 */
function keepConnectedPath(envId: string) {
  return `${journalPath(envId)}${KEEP_CONNECTED}`;
}

/** Writes and removals happen in the order they were asked for, so an earlier "connected" never lands after a later "off". */
let choices: Promise<void> = Promise.resolve();
function recordChoice(record: () => Promise<void>): Promise<void> {
  choices = choices.then(record).catch(() => logger.warn('Could not record whether a local bridge stays connected', {}));
  return choices;
}

function rememberConnected(envId: string) {
  const expectedStops = stops;
  return recordChoice(async () => {
    if (stops !== expectedStops || removing.has(envId) || !journals.has(envId)) return;
    await writeFile(keepConnectedPath(envId), '', { mode: 0o600 });
  });
}

function forgetConnected(envId: string) {
  return recordChoice(() => rm(keepConnectedPath(envId), { force: true }));
}

/** From the directory, not from `journals`: a sign-out can come before the journals are loaded. */
function forgetAllConnected() {
  return recordChoice(async () => {
    const dir = dirname(journalPath('unused'));
    const names = await readdir(dir).catch(() => [] as string[]);
    await Promise.all(names.filter((name) => name.endsWith(KEEP_CONNECTED)).map((name) => rm(join(dir, name), { force: true })));
  });
}

function message(options: MessageBoxOptions) {
  const window = mainWindow;
  return window && !window.isDestroyed() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
}

/**
 * A response this build cannot parse almost always means PageSpace moved ahead
 * of this Desktop build. Logs only the shape of the mismatch (field paths and
 * issue codes), never the values — the payload can carry keys and tokens.
 */
function describeSchemaMismatch(error: z.ZodError) {
  return {
    issues: error.issues.slice(0, 10).map((issue) => ({
      code: issue.code,
      path: issue.path.map((segment) => typeof segment === 'symbol' ? '?' : segment).join('.'),
    })),
  };
}

const UPDATE_DESKTOP_DETAIL = 'Update PageSpace Desktop to connect this computer. This version does not understand the response from PageSpace.';

function showError(error: unknown) {
  if (error instanceof z.ZodError) {
    logger.warn('Local bridge received a response this Desktop version cannot read', describeSchemaMismatch(error));
  }
  if (isQuitting || suspensions > 0) return;
  const detail = error instanceof PairingError ? error.message
    : error instanceof z.ZodError ? UPDATE_DESKTOP_DETAIL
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
  if (isQuitting || suspensions > 0 || pairingInProgress || permissionDialogs.isOpen() || issuingPairing) return false;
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
      if (status === 'pending' || pairingInProgress || permissionDialogs.isOpen()) {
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
  const url = new URL(`${desktopPairingLinks[surface]}/${userCode}`, origin);
  const opened = await withPairingDeadline(() => shell.openExternal(url.href), 5_000).then(() => true, () => false);
  return { userCode, url: url.href, opened };
}

const enrollmentStatus = ({ origin, ownerId, driveId, envId }: SavedPairing) =>
  callPairing(origin, { action: 'status', ownerId, driveId, envId }).then((status) => enrollmentStatusSchema.parse(status));

/** The ONE consent dialog (LEN-10): account, drive, folder and the three levels, drawn natively on macOS. */
async function askConsent(details: DesktopConsentDetails, signal: AbortSignal): Promise<AccessLevel | null> {
  const content = desktopConsentContent(details);
  if (process.platform === 'win32') return windowsBridgeConsent(content, signal);
  return parseDesktopConsent(await bridgeConsent(content));
}

async function removeEnrollment(envId: string) {
  if (removing.has(envId)) return;
  removing.add(envId);
  // Only this computer's dialog: another computer's consent stays open (LEN-28).
  permissionDialogs.abort(envId);
  try {
    await forgetConnected(envId);
    await stopBridge(envId);
    await permissionSave?.catch(() => undefined);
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

async function confirmEnrollment(pairing: SavedPairing, expectedGeneration: number): Promise<void> {
  const { envId, origin, requestId, machinePublicKey, machineName } = pairing;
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
    if (pairing.accessLevel === undefined || !(error instanceof PairingError) || error.status !== 404) throw error;
  }
  if (generation !== expectedGeneration) return;
  // The owner's ONE choice is part of the signed proof (LEN-10): the level the computer is created at
  // is the level that was consented to here, and the server verifies the signature over it.
  const { accessLevel } = pairing;
  if (accessLevel === undefined) throw new PairingError('This pairing was made before access levels existed and cannot be created again. Reconnect it to choose a level.', 500);
  const key = createPrivateKey({ key: Buffer.from(pairing.privateKey, 'base64'), format: 'der', type: 'pkcs8' });
  const signature = sign(null, desktopPairingProof({ requestId, origin, driveId: pairing.driveId, ownerId: pairing.ownerId, machineName, accessLevel }), key).toString('base64');
  await callPairing(origin, { action: 'finalize', requestId, machinePublicKey, machineName, accessLevel, signature })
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

/** Put a changed pairing back where it is kept, and let a sign-out wait for the write. */
async function savePairing(envId: string, pairing: SavedPairing) {
  permissionSave = bridgeKey('update', envId, JSON.stringify(pairing));
  try {
    await permissionSave;
  } finally {
    permissionSave = undefined;
  }
}

/**
 * LEN-7 — a pairing made before access levels has none. The next time it
 * connects, its owner chooses one in the same single consent dialog; nothing
 * is widened until then, and a cancelled dialog connects nothing. PageSpace is
 * told the choice too, so its row carries the level and the signed update
 * reaches the worker as for any other computer.
 */
async function chooseAccessLevel(pairing: SavedPairing, expectedGeneration: number): Promise<SavedPairing | undefined> {
  const { envId, origin } = pairing;
  let status: z.infer<typeof enrollmentStatusSchema>;
  try {
    status = await enrollmentStatus(pairing);
  } catch (error) {
    if (error instanceof PairingError && error.status === 410) await removeEnrollment(envId);
    throw error;
  }
  if (generation !== expectedGeneration) return undefined;
  // The owner may already have chosen on the web: PageSpace's level is the truth, and nothing is asked.
  if (status.accessLevel != null) {
    const chosen = { ...pairing, accessLevel: status.accessLevel };
    await savePairing(envId, chosen);
    return chosen;
  }
  const controller = permissionDialogs.open(envId);
  updateMenu();
  let level: AccessLevel | null;
  try {
    level = await askConsent({ account: status.account ?? pairing.account, origin, drive: pairing.driveName, folder: pairing.root }, controller.signal);
  } finally {
    permissionDialogs.close(envId, controller);
    updateMenu();
  }
  if (generation !== expectedGeneration || controller.signal.aborted) return undefined;
  if (level === null) return undefined;
  // PageSpace first: its row is what the settings show and what it signs from.
  await setAccessLevel(pairing, level);
  if (generation !== expectedGeneration) return undefined;
  const chosen = { ...pairing, accessLevel: level };
  await savePairing(envId, chosen);
  return chosen;
}

/** The owner's level for this computer, through the same owner-only setting the web uses. */
async function setAccessLevel(pairing: SavedPairing, accessLevel: AccessLevel) {
  const endpoint = new URL(`/api/drives/${encodeURIComponent(pairing.driveId)}/envs/${encodeURIComponent(pairing.envId)}`, pairing.origin);
  const cookies = await session.defaultSession.cookies.get({ url: endpoint.href, name: SESSION_COOKIE_NAME });
  const credential = cookies.find((cookie) => cookie.hostOnly && cookie.httpOnly);
  const auth = await getOrLoadSession();
  if (!credential?.value || credential.value !== auth?.sessionToken) {
    throw new PairingError('Sign in to PageSpace Desktop with the account that paired this computer.', 401);
  }
  const response = await fetch(endpoint, {
    method: 'PATCH',
    // The same authenticated shape every pairing action uses: the window's session as a bearer, and its origin.
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential.value}`, Origin: pairing.origin },
    body: JSON.stringify({ accessLevel }),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const data: unknown = await response.json().catch(() => null);
    const parsed = z.object({ error: z.string().max(500) }).safeParse(data);
    throw new PairingError(parsed.success ? parsed.data.error : 'PageSpace refused this access level.', response.status);
  }
}

/** End a worker, giving it time to stop its terminals and commands first; resolves when it is gone. */
function endWorker(child: ChildProcess) {
  return new Promise<void>((resolve) => {
    const deadline = setTimeout(() => child.kill('SIGKILL'), 5_000);
    child.once('close', () => { clearTimeout(deadline); resolve(); });
    // Windows signals terminate the process outright. Disconnect gives the worker
    // time to stop its terminals and in-flight commands before it exits.
    if (process.platform === 'win32') {
      if (child.connected) child.disconnect();
    } else {
      child.kill('SIGTERM');
    }
  });
}

/** The owner's Disconnect, or another connection taking over: off now, and still off when the app starts again. */
async function disconnectBridge(envId: string) {
  await Promise.all([forgetConnected(envId), stopBridge(envId)]);
}

async function stopBridge(envId: string) {
  if (restarts.has(envId)) {
    cancelRestart(envId);
    updateMenu();
  }
  failures.delete(envId);
  folderMissing.delete(envId);
  const pending = stopping.get(envId);
  if (pending) return pending;
  const active = running.get(envId);
  if (!active) return;
  running.delete(envId);
  const exit = endWorker(active.child);
  stopping.set(envId, exit);
  updateMenu();
  await exit;
  stopping.delete(envId);
  updateMenu();
}

/**
 * The owner signs out: every computer stops and stays off at the next start.
 * Recorded first, not once the workers are gone, so an app that is ended
 * meanwhile has already kept the choice.
 */
export async function withLocalBridgesSignedOut<T>(action: () => T | Promise<T>): Promise<T> {
  stops += 1; // A connect that is just being recorded must not land after this.
  const recorded = forgetAllConnected();
  return withLocalBridgesStopped(async () => {
    await recorded;
    return action();
  });
}

/** Stop every bridge while `action` runs. On its own (a quit, another deployment) this is no choice to stay off. */
export async function withLocalBridgesStopped<T>(action: () => T | Promise<T>): Promise<T> {
  generation += 1;
  stops += 1;
  for (const envId of Array.from(restarts.keys())) cancelRestart(envId);
  permissionDialogs.abortAll();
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

/**
 * The window's login ended on its own — expired, or refreshed away — rather
 * than the owner signing out. What needed that login is abandoned: a pairing
 * or consent dialog in progress, and a reconnect still confirming. A running
 * worker and a waiting restart are left alone: they authenticate with the
 * computer's machine key, so the computer stays connected (a sign-out, a
 * deployment change and quit stop them).
 */
export async function withLocalBridgeLoginEnded<T>(action: () => T | Promise<T>): Promise<T> {
  generation += 1;
  permissionDialogs.abortAll();
  updateMenu();
  await permissionSave?.catch(() => undefined);
  return action();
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

function cannotStart(envId: string) {
  return isQuitting || suspensions > 0 || running.has(envId) || restarts.has(envId) || starting.has(envId) || stopping.has(envId) || removing.has(envId);
}

async function resumeBridge(envId: string) {
  if (cannotStart(envId)) return;
  const expectedGeneration = generation;
  starting.add(envId);
  updateMenu();
  try {
    const raw = await bridgeKey('read', envId);
    if (!raw) {
      await removeEnrollment(envId);
      throw new PairingError('The device key is missing. Start a new connection from PageSpace.', 404);
    }
    const stored = savedPairing.parse(JSON.parse(raw));
    if (stored.envId !== envId || generation !== expectedGeneration) return;
    if (process.platform === 'win32' &&
      (!stored.windowsRootId || await windowsBridgeRootId(stored.root) !== stored.windowsRootId)) {
      throw new PairingError('The approved folder moved or was replaced. Connect again to choose a folder.', 409);
    }
    if (generation !== expectedGeneration) return;
    await confirmEnrollment(stored, expectedGeneration);
    if (generation !== expectedGeneration) return;
    // LEN-7: a computer paired before levels existed chooses one here, once. A cancelled dialog connects nothing.
    const pairing = stored.accessLevel === undefined ? await chooseAccessLevel(stored, expectedGeneration) : stored;
    if (!pairing || generation !== expectedGeneration) return;

    launchWorker(envId, pairing);
    await rememberConnected(envId);
  } finally {
    starting.delete(envId);
    updateMenu();
  }
}

/**
 * The app started, and this computer was left connected: connect it again. Like
 * a restart it uses the saved machine key alone — no login, no dialog — and
 * PageSpace decides when the worker asks for its token, whether the computer is
 * still enrolled and its owner still allowed. What only the owner can answer
 * (a pairing that never recorded an access level) waits for Reconnect. A
 * computer whose folder went away tries again through here too, so the folder
 * found later is checked exactly like at a first start.
 */
async function startWithApp(envId: string, keyReadFailures = 0) {
  if (cannotStart(envId)) return;
  const expectedStops = stops;
  starting.add(envId);
  updateMenu();
  try {
    let raw: string | null | undefined;
    try {
      raw = await bridgeKey('read', envId);
    } catch {
      if (stops !== expectedStops) return;
      if (keyReadFailures + 1 >= KEY_READ_ATTEMPTS) {
        bridgeLog(envId, 'could not read the device key; giving up until Reconnect or the next start');
        return;
      }
      const retryIn = scheduleRestart(envId, () => void startWithApp(envId, keyReadFailures + 1), RESTART_MAX_MS);
      bridgeLog(envId, `could not read the device key; trying again in ${retryIn} ms`);
      return;
    }
    if (stops !== expectedStops) return;
    // Nothing of a record that cannot be read is logged: it holds the key.
    const saved = savedPairing.safeParse(parseJournal(raw ?? ''));
    if (!saved.success || saved.data.envId !== envId || saved.data.accessLevel === undefined || saved.data.origin !== getAppOrigin()) {
      bridgeLog(envId, 'not started with the app: the saved pairing needs its owner, or is for another deployment');
      return;
    }
    const pairing = saved.data;
    if (process.platform === 'win32') {
      const rootId = pairing.windowsRootId ? await windowsBridgeRootId(pairing.root).catch(() => null) : null;
      if (stops !== expectedStops) return;
      if (!rootId || rootId !== pairing.windowsRootId) {
        folderMissing.add(envId);
        const retryIn = scheduleRestart(envId, () => void startWithApp(envId), RESTART_MAX_MS);
        bridgeLog(envId, `the approved folder is not there; trying again in ${retryIn} ms`);
        return;
      }
    }
    launchWorker(envId, pairing, true);
  } finally {
    starting.delete(envId);
    updateMenu();
  }
}

/** The delay before restarting a worker that has failed `attempt` times in a row: 1s doubling to a minute. */
function restartDelay(attempt: number) {
  return Math.min(RESTART_INITIAL_MS * 2 ** attempt, RESTART_MAX_MS);
}

/**
 * A worker that exits on its own comes back: Desktop keeps a paired computer
 * connected for as long as it runs. Only a real end stops it for good — the
 * computer revoked or removed, another daemon taking over, or the owner's
 * Disconnect, sign-out or quit. A folder that is away is waited for: the worker
 * checks on every start that it is the very folder that was approved. The
 * restart reuses the pairing already read and confirmed, so it needs neither
 * the user's login nor encrypted storage: the worker's machine key decides
 * whether it may connect.
 */
function scheduleRestart(envId: string, start: () => void, minDelay = 0): number {
  const attempt = failures.get(envId) ?? 0;
  failures.set(envId, attempt + 1);
  const delay = Math.max(restartDelay(attempt), minDelay);
  // Not tied to `generation`: a login that ends on its own must not drop it. Every real stop cancels it instead.
  const timer = setTimeout(() => {
    if (restarts.get(envId) !== timer) return;
    restarts.delete(envId);
    if (isQuitting || suspensions > 0 || removing.has(envId) ||
      running.has(envId) || starting.has(envId) || stopping.has(envId)) {
      updateMenu();
      return;
    }
    try {
      start();
    } catch (error) {
      const retryIn = scheduleRestart(envId, start);
      bridgeLog(envId, `could not start the worker (${error instanceof Error ? error.message : String(error)}); restarting in ${retryIn} ms`);
    }
    updateMenu();
  }, delay);
  timer.unref?.();
  restarts.set(envId, timer);
  return delay;
}

/** An explicit stop: no restart is waiting, and the next start begins the backoff over. */
function cancelRestart(envId: string) {
  clearTimeout(restarts.get(envId));
  restarts.delete(envId);
  failures.delete(envId);
  folderMissing.delete(envId);
}

/** `startedWithApp`: nobody asked for this start just now, so a folder that is not there yet is shown in the menu, not in a dialog. */
function launchWorker(envId: string, pairing: SavedPairing, startedWithApp = false) {
  const path = journalPath(envId);

  const child = fork(join(app.getAppPath(), 'build', 'local-bridge', 'bridge.cjs'), [], {
    cwd: dirname(path),
    execPath: process.execPath,
    execArgv: [],
    // stderr carries the worker's diagnostics into the bridge log; stdout stays unused.
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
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
  // No liveness poll here: the worker's own connection, authenticated by the machine key, is the check.
  // It reconnects through outages and reports 'revoked' when PageSpace revokes the computer (a signed
  // revoke, or 410 when it mints a token). A poll through the window's login stopped a healthy bridge
  // whenever that login signed out, expired or refreshed.
  const active: Running = { child, status: 'Reconnecting' };
  running.set(envId, active);
  bridgeLog(envId, `worker started (pid ${child.pid ?? 'none'})`);
  let pendingOutput = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    const lines = (pendingOutput + chunk).split('\n');
    pendingOutput = lines.pop() ?? '';
    // A line that never ends is still kept, in pieces, rather than held in memory.
    if (pendingOutput.length > 16_384) {
      lines.push(pendingOutput);
      pendingOutput = '';
    }
    for (const line of lines) if (line.trim()) bridgeLog(envId, `worker: ${line}`);
  });
  /** When the current connected stretch began (none while reconnecting), and whether any stretch lasted. */
  let connectedSince: number | undefined;
  let heldConnection = false;
  let wasConnected = false;
  const endConnectedStretch = () => {
    if (connectedSince !== undefined && Date.now() - connectedSince >= RESTART_STABLE_MS) heldConnection = true;
    connectedSince = undefined;
  };
  /** Why this worker must not come back, once it has said so. */
  let terminal: string | undefined;
  let gone = false;
  const onGone = (code: number | null = null, signal: NodeJS.Signals | null = null) => {
    if (gone) return;
    gone = true;
    if (pendingOutput.trim()) bridgeLog(envId, `worker: ${pendingOutput}`);
    const exited = `worker exited (code ${code ?? 'none'}, signal ${signal ?? 'none'})`;
    // Stopped on purpose (Disconnect, removal, sign-out, quit): the stop already took it out of `running`.
    if (running.get(envId) !== active) {
      bridgeLog(envId, `${exited}; stopped${terminal ? `: ${terminal}` : ''}`);
      return;
    }
    running.delete(envId);
    if (terminal) {
      bridgeLog(envId, `${exited}; not restarting: ${terminal}`);
    } else {
      // A worker that held one connection for a while was healthy: its exit starts the backoff over.
      endConnectedStretch();
      if (heldConnection) failures.delete(envId);
      const retryIn = folderMissing.has(envId)
        ? scheduleRestart(envId, () => void startWithApp(envId), RESTART_MAX_MS)
        : scheduleRestart(envId, () => launchWorker(envId, pairing, startedWithApp));
      bridgeLog(envId, `${exited}; restarting in ${retryIn} ms`);
    }
    updateMenu();
  };
  child.on('message', (status: unknown) => {
    if (running.get(envId) !== active) return;
    if (typeof status === 'string' && /^[a-z_]{1,32}$/.test(status)) bridgeLog(envId, `status ${status}`);
    if (status === 'connected' || status === 'reconnecting') {
      if (status === 'connected') {
        connectedSince ??= Date.now();
        wasConnected = true;
        folderMissing.delete(envId);
      } else endConnectedStretch();
      active.status = status === 'connected' ? 'Connected' : 'Reconnecting';
      updateMenu();
    }
    if (status === 'revoked') {
      terminal = 'revoked';
      void removeEnrollment(envId);
    }
    if (status === 'folder_unavailable') {
      const known = folderMissing.has(envId);
      folderMissing.add(envId);
      // Still in `running`: its exit schedules the next try.
      void endWorker(child);
      updateMenu();
      if (!known && (wasConnected || !startedWithApp)) {
        showError(new PairingError('The approved folder is not there, or was replaced. This computer connects again when the folder is back. To use another folder, connect again.', 409));
      }
    }
    if (status === 'superseded') {
      terminal = 'superseded';
      void disconnectBridge(envId);
      showError(new PairingError('Another PageSpace connection took over this computer. Choose Reconnect from the PageSpace menu to connect it here again.', 409));
    }
  });
  // A worker that never started emits 'error' and may not emit 'close'; `onGone` runs once either way.
  child.on('error', (error) => {
    bridgeLog(envId, `worker error: ${error.message}`);
    if (child.pid === undefined) onGone();
  });
  child.once('close', (code: number | null, signal: NodeJS.Signals | null) => onGone(code, signal));
  // The access level alone decides what this computer may do (LEN-7): PageSpace sends it to the worker as a
  // signed update on connect. The worker carries the machine key and the pinned server key — nothing about the owner.
  child.send({
    host: pairing.origin, ownerId: pairing.ownerId, root: pairing.root, rootDevice: pairing.rootDevice, rootInode: pairing.rootInode,
    nativeHelper: localBridgeNativeExecutable(), windowsRootId: pairing.windowsRootId,
    credential: {
      kind: 'machine', envId, enrollmentId: pairing.enrollmentId, privateKey: pairing.privateKey,
      serverKeyId: pairing.serverKeyId, serverPublicKey: pairing.serverPublicKey, scopes: [], createdAt: new Date().toISOString(),
    },
  }, (error) => {
    // The launch never reached the worker: end it, and its exit restarts it like any other.
    if (error && running.get(envId) === active) child.kill('SIGKILL');
  });
}

/**
 * "Edit permissions" (LEN-10) is the ONE setting the owner sees in
 * PageSpace — the computer's access level — so it opens that same settings page
 * in the app window. Nothing to confirm in Desktop: a level saved there
 * reaches the connection as a signed update without a reconnect, and the page
 * says when the computer has confirmed it.
 *
 * Web sends this URL on to Imago's local environments, `?env=` kept.
 */
async function editBridgePermissions(envId: string) {
  if (isQuitting || suspensions > 0 || starting.has(envId) || stopping.has(envId) || removing.has(envId)) return;
  const journal = journals.get(envId);
  if (!journal) return;
  const expectedGeneration = generation;
  try {
    const raw = await bridgeKey('read', envId);
    const pairing = raw ? savedPairing.parse(JSON.parse(raw)) : undefined;
    if (!pairing || pairing.envId !== envId || generation !== expectedGeneration || getAppOrigin() !== pairing.origin) return;
    const url = new URL(`/dashboard/${encodeURIComponent(pairing.driveId)}/settings/environments?env=${encodeURIComponent(envId)}`, pairing.origin);
    const window = mainWindow;
    if (!window || window.isDestroyed()) return;
    app.focus({ steal: true });
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    await window.loadURL(url.toString());
  } catch (error) {
    if (generation === expectedGeneration) showError(error);
  }
}

export async function pairLocalBridge(requestId: unknown) {
  const id = desktopPairingId.safeParse(requestId);
  if (!id.success || pairingInProgress || permissionDialogs.isOpen() || isQuitting || suspensions > 0) return false;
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

    // WHY A FOLDER PICKER IS ABOUT TO OPEN (LEN-10). The person approved a code in a browser — possibly
    // minutes ago, possibly in the other pairing direction — and nothing told them that their file browser
    // was about to appear, or why. One dialog says what is happening, names the account and the drive this
    // computer will be paired to, and offers a way out that connects nothing.
    const notice = permissionDialogs.open(pairing.envId);
    let proceed: boolean;
    try {
      proceed = await bridgeConsentDialog(
        'Choose the folder PageSpace may work in',
        [
          // The same one-line rule the consent dialog uses: a value can never add a line here.
          `PageSpace account: ${oneLine(pairing.account)}`,
          `Deployment: ${oneLine(origin)}`,
          `Drive: ${oneLine(pairing.driveName)}`,
          '',
          'Next, a folder picker asks for a project folder on this computer: the folder PageSpace may read and write files in. After it, one more dialog asks what PageSpace may do on this computer without asking you.',
        ].join('\n'),
        ['Choose folder', 'Not now'], notice.signal, mainWindow, 0,
      ).then((pick) => !notice.signal.aborted && pick.response === 0, () => false);
    } finally {
      permissionDialogs.close(pairing.envId, notice);
    }
    if (generation !== expectedGeneration || getAppOrigin() !== origin) return false;
    if (!proceed) throw new PairingError('The folder prompt was dismissed. Choose Connect this computer again to retry.', 400);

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

    // THE CONSENT (LEN-10): one dialog naming the account, the drive and this folder, offering the three
    // access levels with Ask me selected — and asking once before it gives Full access.
    const controller = permissionDialogs.open(pairing.envId);
    let consent: AccessLevel | null;
    try {
      consent = await askConsent({ account: pairing.account, origin, drive: pairing.driveName, folder: root }, controller.signal);
    } finally {
      permissionDialogs.close(pairing.envId, controller);
    }
    if (generation !== expectedGeneration || getAppOrigin() !== origin) return false;
    if (consent === null) {
      throw new PairingError('The permission dialog was cancelled. Choose Connect this computer again to retry.', 400);
    }
    const accessLevel = consent;

    const keys = generateKeyPairSync('ed25519');
    const saved: SavedPairing = {
      ...pairing, requestId: id.data, root, rootDevice: String(rootInfo.dev), rootInode: String(rootInfo.ino), accessLevel,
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
  const expectedStops = stops;
  const dir = dirname(journalPath('unused'));
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!envIdSchema.safeParse(name).success) continue;
    const raw = await readFile(journalPath(name), 'utf8').catch(() => '');
    const journal = z.object({ label: z.string().min(1), envId: envIdSchema }).safeParse(parseJournal(raw));
    if (journal.success && journal.data.envId === name) journals.set(name, journal.data);
  }
  updateMenu();
  for (const envId of Array.from(journals.keys())) {
    const kept = await access(keepConnectedPath(envId)).then(() => true, () => false);
    if (stops !== expectedStops) return; // Signed out, or quitting, while this was reading.
    if (kept) void startWithApp(envId);
  }
}

function parseJournal(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return null; }
}

export function localBridgeMenuItems(): MenuItemConstructorOptions[] {
  if (!supportsLocalBridge()) return [];
  if (!journals.size) return [{ label: 'Local environments · Disconnected', enabled: false }, { type: 'separator' }];
  return [...Array.from(journals.values(), ({ label, envId }) => {
    const active = running.get(envId);
    const busy = starting.has(envId) || stopping.has(envId) || removing.has(envId);
    const dialogOpen = permissionDialogs.isOpen();
    const canChange = !busy && !dialogOpen && !isQuitting && suspensions === 0;
    const restarting = restarts.has(envId);
    const status = folderMissing.has(envId) ? 'Folder not found'
      : active?.status ?? (starting.has(envId) || restarting ? 'Reconnecting' : 'Disconnected');
    return {
      label: `${label} (${envId.slice(-6)}) · ${status}`,
      submenu: [
        // LEN-10: the computer's access level, in the settings page PageSpace shows.
        { label: 'Edit permissions…', enabled: canChange && !pairingInProgress, click: () => { void editBridgePermissions(envId); } },
        active || restarting
          ? { label: 'Disconnect', enabled: canChange, click: () => { void disconnectBridge(envId); } }
          : { label: 'Reconnect', enabled: canChange, click: () => { void resumeBridge(envId).catch(showError); } },
      ],
    };
  }), { type: 'separator' }];
}
