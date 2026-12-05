import { z } from 'zod';
import { accessLevelSchema, type AccessLevel } from './access-level';

export const DESKTOP_PAIRING_KIND = 'desktop-environment-pairing';
export const DESKTOP_PAIRING_CODE_KIND = 'desktop-environment-pairing-code';
export const DESKTOP_PAIRING_TTL_MS = 5 * 60_000;
export const DESKTOP_PAIRING_POLL_GRACE_MS = 30_000;
export const DESKTOP_PERMISSION_DENIED = 'desktop_permission_denied';
/**
 * The refusal a LEGACY Desktop pairing's local limit gives (LEN-7): a computer
 * paired by a Desktop build that predates access levels keeps the three
 * switches its owner chose then, and asks nothing wider, until the owner
 * chooses a level in the single dialog Desktop shows on its next connect.
 */
export const DESKTOP_PERMISSION_GUIDANCE =
  'This computer was paired by an older PageSpace Desktop and has not chosen an access level yet. Open PageSpace Desktop on that computer and choose one in the dialog it shows, or set the access level in the environment’s settings.';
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
export const desktopPairingSurfaces = {
  classic: '/settings/local-envs/connect',
  imago: '/imago/account/local-envs/connect',
} as const;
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
export type DesktopPermissions = z.infer<typeof desktopPermissions>;

/**
 * The consent a Desktop pairing records NOW: one access level, chosen in one
 * dialog, with Ask me the default (LEN-10).
 */
export const desktopConsent = z.strictObject({ accessLevel: accessLevelSchema });
export type DesktopConsent = z.infer<typeof desktopConsent>;

/** The server operations a LEGACY consent allows — the local limit an older Desktop pairing keeps until its owner chooses a level. */
export function desktopPolicyOps({ write, execute, terminal }: DesktopPermissions) {
  return [
    'fs_read' as const,
    ...(write ? ['fs_write' as const] : []),
    ...(execute ? ['exec' as const] : []),
    ...(terminal ? ['pty_open' as const] : []),
  ];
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
