import { desktopPairingSurfaces } from '@pagespace/lib/env-bridge/desktop-pairing';

export function openComputerSetup(driveId = '') {
  window.location.assign(`${desktopPairingSurfaces.classic}?drive=${encodeURIComponent(driveId)}`);
}
