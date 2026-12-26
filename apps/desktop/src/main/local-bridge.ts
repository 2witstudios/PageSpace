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
import { hasErrorCode } from './error-utils';
import { bridgeConsent, bridgeKeychain, localBridgeNativeExecutable, macBridgeRootId, stopNativeBridgeTools, windowsBridgeRootId } from './local-bridge-native';
import { createBridgeLog, type BridgeLog } from './local-bridge-log';
import { createPermissionDialogs, parseDesktopConsent, windowsBridgeConsent, bridgeConsentDialog } from './local-bridge-permission-dialog';
import { windowsBridgeKey } from './local-bridge-windows';
import { logger } from './logger';
import { SESSION_COOKIE_NAME } from './session-cookie';
import { isQuitting, mainWindow, setIsQuitting } from './state';

const windowsRealpath = promisify(realpathCallback.native);
const ENROLLMENT_DIR = 'local-environments';
const KEEP_CONNECTED = '.keep-connected';
const STAY_OFF = '.stay-off';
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
  // macOS: the UUID of the folder's volume. `rootDevice` is a number given out at each mount, so with this
  // the folder is known by volume and inode instead. Absent on an earlier pairing, and on a volume without one.
  rootVolume: z.string().min(1).optional(),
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
/** A key that cannot be read is tried again this often, and at once when the computer wakes or is unlocked. */
const KEY_RETRY_MS = 5 * 60_000;
/** Why a computer that should be connected is waiting: its key cannot be read, or its approved folder is not there or is another one. */
type Wait = 'key' | 'folder_missing' | 'folder_changed';
const waits = new Map<string, Wait>();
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

/** `read-quiet` never shows a macOS Keychain prompt: it fails instead. Windows encrypted storage never prompts. */
function bridgeKey(action: 'read' | 'read-quiet' | 'write' | 'update' | 'delete', envId: string, data?: string) {
  return process.platform === 'win32'
    ? windowsBridgeKey(action === 'read-quiet' ? 'read' : action, journalPath(envId), data)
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

/** Written only when the file above cannot be removed: while this one exists, the computer does not start with the app either. */
function stayOffPath(envId: string) {
  return `${journalPath(envId)}${STAY_OFF}`;
}

/** Writes and removals happen in the order they were asked for, so an earlier "connected" never lands after a later "off". */
let choices: Promise<unknown> = Promise.resolve();
function recordChoice<T>(record: () => Promise<T>): Promise<T> {
  const recorded = choices.then(record);
  choices = recorded.catch(() => undefined);
  return recorded;
}

function rememberConnected(envId: string) {
  const expectedStops = stops;
  return recordChoice(async () => {
    if (stops !== expectedStops || removing.has(envId) || !journals.has(envId)) return;
    await rm(stayOffPath(envId), { force: true });
    await writeFile(keepConnectedPath(envId), '', { mode: 0o600 });
  }).catch(() => logger.warn('Could not record that a local bridge stays connected', {}));
}

/** A disk or a scanner in the way is often gone a moment later. */
const RECORD_OFF_DELAYS_MS = [0, 250, 1_000];
async function untilRecorded(attempt: () => Promise<boolean>): Promise<boolean> {
  for (const delay of RECORD_OFF_DELAYS_MS) {
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    if (await attempt()) return true;
  }
  return false;
}
const succeeds = (work: Promise<unknown>) => work.then(() => true, () => false);

/** Either record is enough: the "connected" file gone, or the "stay off" file there. */
function recordOff(envId: string) {
  return untilRecorded(async () => await succeeds(rm(keepConnectedPath(envId), { force: true })) ||
    succeeds(writeFile(stayOffPath(envId), '', { mode: 0o600 })));
}

/** @returns whether the choice is on disk. */
function forgetConnected(envId: string): Promise<boolean> {
  return recordChoice(() => recordOff(envId));
}

/** From the directory, not only from `journals`: a sign-out can come before the journals are loaded. */
function forgetAllConnected(): Promise<boolean> {
  return recordChoice(async () => {
    const envIds = new Set(journals.keys());
    const listed = await untilRecorded(async () => {
      try {
        const names = await readdir(dirname(journalPath('unused')));
        for (const name of names) if (name.endsWith(KEEP_CONNECTED)) envIds.add(name.slice(0, -KEEP_CONNECTED.length));
        return true;
      } catch (error) {
        return hasErrorCode(error, 'ENOENT'); // No computer was ever paired here.
      }
    });
    const recorded = await Promise.all(Array.from(envIds, recordOff));
    return listed && recorded.every(Boolean);
  });
}

let tellingNotRecorded = false;
/** The computer is off now, but nothing on disk says so for the next start. */
function tellOffNotRecorded() {
  logger.error('Could not record that a local bridge stays off', {});
  if (isQuitting || tellingNotRecorded) return;
  tellingNotRecorded = true;
  void message({
    type: 'warning',
    message: 'PageSpace could not save that this computer stays off',
    detail: 'It is disconnected now, but could connect again the next time PageSpace Desktop starts. Check that your disk has free space and can be written to. After the next start, choose Disconnect from the PageSpace menu if it is connected.',
  }).catch(() => undefined).finally(() => { tellingNotRecorded = false; });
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
    await rm(stayOffPath(envId), { force: true }).catch(() => undefined);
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
  // After one that is still being written: whoever waits for the last waits for all.
  const save = Promise.allSettled([permissionSave]).then(() => bridgeKey('update', envId, JSON.stringify(pairing)));
  permissionSave = save;
  try {
    await save;
  } finally {
    if (permissionSave === save) permissionSave = undefined;
  }
}

/**
 * Is the folder at the saved path the one its owner approved? `pairing` is the
 * pairing with the identity found now. macOS knows it by volume UUID and inode;
 * a pairing from before that, or a volume without a UUID, by device number and
 * inode as before. When this cannot be told, it is left to the worker, which
 * checks for itself before it connects.
 */
async function approvedFolder(pairing: SavedPairing): Promise<{ state: 'same' | 'changed' | 'unknown'; pairing: SavedPairing } | { state: 'missing' }> {
  if (process.platform === 'win32') {
    const rootId = pairing.windowsRootId ? await windowsBridgeRootId(pairing.root).catch(() => null) : null;
    return rootId && rootId === pairing.windowsRootId ? { state: 'same', pairing } : { state: 'missing' };
  }
  const found = await macBridgeRootId(pairing.root).catch(() => undefined);
  if (found === undefined) return { state: 'unknown', pairing };
  if (found === null) return { state: 'missing' };
  const same = found.inode === pairing.rootInode &&
    (pairing.rootVolume ? found.volume === pairing.rootVolume : found.device === pairing.rootDevice);
  return { state: same ? 'same' : 'changed', pairing: { ...pairing, rootDevice: found.device, rootInode: found.inode, rootVolume: found.volume } };
}

/** The old check has just matched, so this is the moment the volume can be saved. Not saved, the next start tries again. */
async function saveNewVolume(saved: SavedPairing, found: SavedPairing) {
  if (saved.rootVolume || !found.rootVolume) return;
  await savePairing(found.envId, found).catch(() => bridgeLog(found.envId, 'could not save the volume of the approved folder; trying again at the next start'));
}

/** Another folder is where the approved one was, as far as this computer can tell. Only its owner can say that it is right. */
async function confirmChangedFolder({ envId, root }: SavedPairing): Promise<boolean> {
  const controller = permissionDialogs.open(envId);
  updateMenu();
  try {
    const { response } = await bridgeConsentDialog(
      'Is this still the right folder?',
      [
        `Folder: ${oneLine(root)}`,
        '',
        'The folder, or the disk it is on, is not the one you approved for PageSpace. This happens when it was replaced, restored or copied. PageSpace works in this folder only if you allow it.',
      ].join('\n'),
      ['Use this folder', 'Cancel'], controller.signal,
    );
    return !controller.signal.aborted && response === 0;
  } finally {
    permissionDialogs.close(envId, controller);
    updateMenu();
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
  const [recorded] = await Promise.all([forgetConnected(envId), stopBridge(envId)]);
  if (!recorded) tellOffNotRecorded();
}

async function stopBridge(envId: string) {
  if (restarts.has(envId)) {
    cancelRestart(envId);
    updateMenu();
  }
  failures.delete(envId);
  waits.delete(envId);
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
  const recorded = recordLocalBridgesSignedOut();
  return withLocalBridgesStopped(async () => {
    await recorded;
    return action();
  });
}

/** The first moment of a sign-out: PageSpace has yet to answer, and an app that is ended before it does stays off all the same. */
export async function recordLocalBridgesSignedOut(): Promise<void> {
  stops += 1; // A connect that is just being recorded must not land after this.
  if (!await forgetAllConnected()) tellOffNotRecorded();
}

/** Stop every bridge while `action` runs. On its own (a quit, another deployment) this is no choice to stay off. */
export async function withLocalBridgesStopped<T>(action: () => T | Promise<T>): Promise<T> {
  generation += 1;
  stops += 1;
  for (const envId of Array.from(restarts.keys())) cancelRestart(envId);
  // Also for a try that is under way, whose timer is already gone.
  waits.clear();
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
    let pairing = stored.accessLevel === undefined ? await chooseAccessLevel(stored, expectedGeneration) : stored;
    if (!pairing || generation !== expectedGeneration) return;
    // A folder that is not there is left to the worker, which says so and is then tried again.
    const folder = await approvedFolder(pairing);
    if (generation !== expectedGeneration) return;
    if (folder.state === 'changed') {
      if (!await confirmChangedFolder(pairing) || generation !== expectedGeneration) return;
      await savePairing(envId, folder.pairing);
      pairing = folder.pairing;
    } else if (folder.state === 'same') {
      await saveNewVolume(pairing, folder.pairing);
      pairing = folder.pairing;
    }
    if (generation !== expectedGeneration) return;

    launchWorker(envId, pairing);
    await rememberConnected(envId);
  } finally {
    starting.delete(envId);
    updateMenu();
  }
}

/** The owner's Reconnect. A computer that was waiting for its key or folder goes back to waiting when this does not connect it. */
async function reconnectBridge(envId: string) {
  const waiting = waits.get(envId);
  const expectedStops = stops;
  if (waiting && restarts.has(envId)) cancelRestart(envId);
  try {
    await resumeBridge(envId);
  } catch (error) {
    showError(error);
  } finally {
    if (waiting && stops === expectedStops && journals.has(envId) && !cannotStart(envId)) {
      waitAndStart(envId, waiting);
      updateMenu();
    }
  }
}

/** Try the start again later, and say meanwhile in the menu what it is waiting for. */
function waitAndStart(envId: string, wait: Wait, minDelay = wait === 'key' ? KEY_RETRY_MS : RESTART_MAX_MS) {
  waits.set(envId, wait);
  return scheduleRestart(envId, () => void startWithApp(envId, true), minDelay);
}

let wakes = 0;
/** The computer woke or was unlocked, and the Keychain most likely with it: no need to wait any longer. */
export function retryUnreadableBridgeKeys() {
  wakes += 1;
  for (const [envId, wait] of waits) {
    if (wait !== 'key' || !restarts.has(envId)) continue;
    clearTimeout(restarts.get(envId));
    restarts.delete(envId);
    void startWithApp(envId, true);
  }
}

/**
 * The app started, and this computer was left connected: connect it again. Like
 * a restart it uses the saved machine key alone — no login, no dialog — and
 * PageSpace decides when the worker asks for its token, whether the computer is
 * still enrolled and its owner still allowed. What only the owner can answer
 * (a pairing that never recorded an access level) waits for Reconnect. A
 * computer whose folder went away tries again through here too, so the folder
 * found later is checked exactly like at a first start. `again`: only the first
 * read of the key may make macOS ask the person to unlock it.
 */
async function startWithApp(envId: string, again = false) {
  if (cannotStart(envId)) return;
  const expectedStops = stops;
  const expectedWakes = wakes;
  starting.add(envId);
  updateMenu();
  try {
    let raw: string | null | undefined;
    try {
      raw = await bridgeKey(again ? 'read-quiet' : 'read', envId);
    } catch {
      if (stops !== expectedStops) return;
      const retryIn = waitAndStart(envId, 'key', wakes === expectedWakes ? KEY_RETRY_MS : 0);
      bridgeLog(envId, `could not read the device key; trying again in ${retryIn} ms`);
      return;
    }
    if (stops !== expectedStops) return;
    if (waits.get(envId) === 'key') {
      waits.delete(envId);
      failures.delete(envId);
    }
    // Nothing of a record that cannot be read is logged: it holds the key.
    const saved = savedPairing.safeParse(parseJournal(raw ?? ''));
    if (!saved.success || saved.data.envId !== envId || saved.data.accessLevel === undefined || saved.data.origin !== getAppOrigin()) {
      waits.delete(envId);
      bridgeLog(envId, 'not started with the app: the saved pairing needs its owner, or is for another deployment');
      return;
    }
    const folder = await approvedFolder(saved.data);
    if (stops !== expectedStops) return;
    if (folder.state === 'missing' || folder.state === 'changed') {
      const retryIn = waitAndStart(envId, folder.state === 'changed' ? 'folder_changed' : 'folder_missing');
      bridgeLog(envId, `the approved folder is ${folder.state === 'changed' ? 'another one now' : 'not there'}; trying again in ${retryIn} ms`);
      return;
    }
    if (folder.state === 'same' && waits.delete(envId)) failures.delete(envId); // Only the connection is missing now.
    await saveNewVolume(saved.data, folder.pairing);
    if (stops !== expectedStops) return;
    try {
      launchWorker(envId, folder.pairing, true);
    } catch (error) {
      const retryIn = scheduleRestart(envId, () => void startWithApp(envId, true));
      bridgeLog(envId, `could not start the worker (${error instanceof Error ? error.message : String(error)}); trying again in ${retryIn} ms`);
    }
  } finally {
    if (stops !== expectedStops) waits.delete(envId);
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
  waits.delete(envId);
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
      const wait = waits.get(envId);
      const retryIn = wait
        ? waitAndStart(envId, wait)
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
        waits.delete(envId);
      } else endConnectedStretch();
      active.status = status === 'connected' ? 'Connected' : 'Reconnecting';
      updateMenu();
    }
    if (status === 'revoked') {
      terminal = 'revoked';
      void removeEnrollment(envId);
    }
    if (status === 'folder_unavailable') {
      const known = waits.has(envId);
      waits.set(envId, 'folder_missing');
      // Still in `running`: its exit schedules the next try.
      void endWorker(child);
      updateMenu();
      if (!known && (wasConnected || !startedWithApp)) {
        const allow = process.platform === 'win32' ? '' : ' To allow the folder that is there now, choose Reconnect from the PageSpace menu.';
        showError(new PairingError(`The approved folder is not there, or was replaced. This computer connects again when the folder is back.${allow} To use another folder, connect again.`, 409));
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
    rootVolume: pairing.rootVolume, nativeHelper: localBridgeNativeExecutable(), windowsRootId: pairing.windowsRootId,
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
    // Only for the very folder just looked at. Without it, the first start saves the volume.
    const found = windows ? undefined : await macBridgeRootId(root).catch(() => undefined);
    const rootVolume = found?.device === String(rootInfo.dev) && found.inode === String(rootInfo.ino) ? found.volume : undefined;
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
      ...(rootVolume && { rootVolume }),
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
    const kept = await succeeds(access(keepConnectedPath(envId)));
    // Anything but its plain absence counts as "stay off".
    const off = await access(stayOffPath(envId)).then(() => true, (error: unknown) => !hasErrorCode(error, 'ENOENT'));
    if (stops !== expectedStops) return; // Signed out, or quitting, while this was reading.
    if (kept && !off) void startWithApp(envId);
  }
}

function parseJournal(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return null; }
}

const WAIT_LABELS: Record<Wait, () => string> = {
  key: () => process.platform === 'win32' ? 'Waiting for encrypted storage' : 'Waiting for Keychain',
  folder_missing: () => 'Folder not found',
  folder_changed: () => 'Folder changed',
};

export function localBridgeMenuItems(): MenuItemConstructorOptions[] {
  if (!supportsLocalBridge()) return [];
  if (!journals.size) return [{ label: 'Local environments · Disconnected', enabled: false }, { type: 'separator' }];
  return [...Array.from(journals.values(), ({ label, envId }) => {
    const active = running.get(envId);
    const busy = starting.has(envId) || stopping.has(envId) || removing.has(envId);
    const dialogOpen = permissionDialogs.isOpen();
    const canChange = !busy && !dialogOpen && !isQuitting && suspensions === 0;
    const restarting = restarts.has(envId);
    const wait = waits.get(envId);
    const status = wait ? WAIT_LABELS[wait]()
      : active?.status ?? (starting.has(envId) || restarting ? 'Reconnecting' : 'Disconnected');
    return {
      label: `${label} (${envId.slice(-6)}) · ${status}`,
      submenu: [
        // LEN-10: the computer's access level, in the settings page PageSpace shows.
        { label: 'Edit permissions…', enabled: canChange && !pairingInProgress, click: () => { void editBridgePermissions(envId); } },
        ...(!active && (wait || !restarting)
          ? [{ label: 'Reconnect', enabled: canChange, click: () => { void reconnectBridge(envId); } }] : []),
        ...(active || restarting
          ? [{ label: 'Disconnect', enabled: canChange, click: () => { void disconnectBridge(envId); } }] : []),
      ],
    };
  }), { type: 'separator' }];
}
