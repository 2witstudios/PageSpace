import { z } from 'zod';

export const DESKTOP_PAIRING_KIND = 'desktop-environment-pairing';
export const DESKTOP_PAIRING_TTL_MS = 5 * 60_000;
export const desktopPairingId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const desktopPermissions = z.strictObject({
  write: z.boolean(),
  execute: z.boolean(),
  terminal: z.boolean(),
});
export type DesktopPermissions = z.infer<typeof desktopPermissions>;

export function desktopPairingAction(driveId: string, origin: string) {
  return { purpose: DESKTOP_PAIRING_KIND, driveId, origin };
}

export function desktopPairingProof(input: {
  requestId: string;
  origin: string;
  driveId: string;
  ownerId: string;
  machineName: string;
  permissions: DesktopPermissions;
}) {
  const { requestId, origin, driveId, ownerId, machineName, permissions } = input;
  return new TextEncoder().encode(JSON.stringify([
    DESKTOP_PAIRING_KIND, requestId, origin, driveId, ownerId, machineName,
    permissions.write, permissions.execute, permissions.terminal,
  ]));
}

export function desktopPolicyOps({ write, execute, terminal }: DesktopPermissions) {
  return [
    'fs_read' as const,
    ...(write ? ['fs_write' as const] : []),
    ...(execute ? ['exec' as const] : []),
    ...(terminal ? ['pty_open' as const] : []),
  ];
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
  ownerApproval: z.object({
    rpId: z.string().min(1),
    origin: z.string().url(),
    credentials: z.array(z.object({
      credentialId: z.string().min(1),
      publicKeyCose: z.string().min(1),
    })).min(1),
  }),
});
