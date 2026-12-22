import { desktopPairingSurfaces } from '@pagespace/lib/env-bridge/desktop-pairing';

export function computerSetupUrl(driveId: string) {
  return new URL(`${desktopPairingSurfaces.imago}?drive=${encodeURIComponent(driveId)}`, window.location.origin).href;
}

export function openComputerSetup(driveId: string) {
  window.location.assign(computerSetupUrl(driveId));
}
