import { tryOpenDesktopPairing } from '@pagespace/lib/env-bridge/desktop-pairing-client';

export async function openComputerSetup(driveId = '') {
  const setup = `/settings/local-envs/connect?drive=${encodeURIComponent(driveId)}`;
  if (await tryOpenDesktopPairing(window.electron, driveId)) return;
  window.location.assign(setup);
}
