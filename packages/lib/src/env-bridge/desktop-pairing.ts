import { z } from 'zod';
import { ACCESS_LEVEL_LABELS, ACCESS_LEVEL_SUMMARIES, ACCESS_LEVELS, DEFAULT_ACCESS_LEVEL, FULL_ACCESS_WARNING, accessLevelSchema, type AccessLevel } from './access-level';

export const DESKTOP_PAIRING_KIND = 'desktop-environment-pairing';
export const DESKTOP_PAIRING_CODE_KIND = 'desktop-environment-pairing-code';
export const DESKTOP_PAIRING_TTL_MS = 5 * 60_000;
export const DESKTOP_PAIRING_POLL_GRACE_MS = 30_000;
export const DESKTOP_PERMISSION_DENIED = 'desktop_permission_denied';
/**
 * `DESKTOP_PERMISSION_DENIED` is answered by the worker bundled with a Desktop
 * build from BEFORE access levels, when the three switches its owner chose
 * then refuse an operation. Today's daemon carries no such limit and never
 * answers it: the access level alone decides. PageSpace still reads the
 * reason, because an older Desktop can send it for as long as it is installed.
 *
 * `DESKTOP_PERMISSION_GUIDANCE` is what the owner is told beside that refusal,
 * and beside a computer paired before levels existed that has not chosen one
 * yet: where to choose.
 */
export const DESKTOP_PERMISSION_GUIDANCE =
  'This computer was paired by an older PageSpace Desktop and has not chosen an access level yet. Choose Edit permissions for it in the PageSpace menu bar or system tray, or set the access level in the environment’s settings.';
export const desktopPairingId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const desktopPairingUserCode = z.string().regex(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
export const desktopPairingStart = z.object({
  userCode: desktopPairingUserCode, deviceCode: desktopPairingId, expiresAt: z.string().datetime(),
});
export const desktopPairingDecision = z.object({ status: z.enum(['pending', 'approved', 'denied']) });
export const desktopPairingBrowserHandoff = z.object({
  userCode: desktopPairingUserCode, url: z.string().url(), opened: z.boolean(),
});
export type DesktopPairingBrowserHandoff = z.infer<typeof desktopPairingBrowserHandoff>;
/** The pairing page's address, per surface. */
export const desktopPairingSurfaces = {
  classic: '/settings/local-envs/connect',
  imago: '/account/local-envs/connect',
} as const;
/**
 * What the desktop app opens for it. The app updates itself while a self-hosted server may not,
 * so it uses the addresses servers from before the move to the root answer too; later ones
 * redirect them.
 */
export const desktopPairingLinks = {
  classic: '/settings/local-envs/connect',
  imago: '/imago/account/local-envs/connect',
} as const satisfies Record<keyof typeof desktopPairingSurfaces, string>;
export type DesktopPairingSurface = keyof typeof desktopPairingSurfaces;

/**
 * LEGACY: the three permission switches a Desktop pairing recorded before
 * access levels existed (write, execute, terminal). Nothing writes it any
 * more (LEN-7); it survives only so a saved pairing from an older Desktop
 * build still loads and keeps the limit its owner chose at the time.
 */
export const desktopPermissions = z.strictObject({
  write: z.boolean(),
  execute: z.boolean(),
  terminal: z.boolean(),
});

/**
 * The consent a Desktop pairing records NOW: one access level, chosen in one
 * dialog, with Ask me the default (LEN-10).
 */
export const desktopConsent = z.strictObject({ accessLevel: accessLevelSchema });

/** Who and what the ONE consent dialog names (LEN-10): the account, the drive and the folder. */
export interface DesktopConsentDetails {
  account: string;
  origin: string;
  drive: string;
  folder: string;
}

/** One display line: control, format and line/paragraph separators become spaces, so a value can never add a line to a dialog. */
export function oneLine(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
}

/**
 * Everything the Desktop consent dialog shows, built once so macOS (the native
 * helper), Windows (message boxes) and the tests say the same words: the
 * identity lines, the three levels in rising order each with its summary, the
 * level that is selected by default, and the one warning Full access asks to
 * confirm. Pure: plain data in, plain data out.
 */
export function desktopConsentContent(details: DesktopConsentDetails) {
  return {
    identity: [
      `PageSpace account: ${oneLine(details.account)}`,
      `Deployment: ${oneLine(details.origin)}`,
      `Drive: ${oneLine(details.drive)}`,
      `Folder: ${oneLine(details.folder)}`,
    ],
    title: 'Allow this computer to connect?',
    question: 'What can PageSpace do on this computer without asking you? You can change this later in the environment’s settings.',
    levels: ACCESS_LEVELS.map((level) => ({ level, label: ACCESS_LEVEL_LABELS[level], summary: ACCESS_LEVEL_SUMMARIES[level] })),
    defaultLevel: DEFAULT_ACCESS_LEVEL,
    fullAccessWarning: FULL_ACCESS_WARNING,
    footnote: 'File contents and results can be sent to PageSpace. Closing this window after connecting keeps the connection available. Disconnect or quit from the menu bar to stop the connection.',
  };
}

export function desktopPairingProof(input: {
  requestId: string;
  origin: string;
  driveId: string;
  ownerId: string;
  machineName: string;
  accessLevel: AccessLevel;
}) {
  const { requestId, origin, driveId, ownerId, machineName, accessLevel } = input;
  return new TextEncoder().encode(JSON.stringify([
    DESKTOP_PAIRING_KIND, requestId, origin, driveId, ownerId, machineName, accessLevel,
  ]));
}

export const desktopPairingDetails = z.object({
  ownerId: z.string().min(1),
  account: z.string().min(1),
  driveId: z.string().min(1),
  driveName: z.string().min(1),
  origin: z.string().url(),
  envId: z.string().min(1),
  enrollmentId: z.string().min(1),
  serverKeyId: z.string().min(1),
  serverPublicKey: z.string().min(1),
});
