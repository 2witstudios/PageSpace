import { tryOpenDesktopPairing } from '@pagespace/lib/env-bridge/desktop-pairing-client';
import { signInOrigin } from '@/lib/auth/sign-in-url';

export function computerSetupUrl(driveId: string) {
  const setup = `/settings/local-envs/connect?drive=${encodeURIComponent(driveId)}`;
  const webOrigin = process.env.NEXT_PUBLIC_WEB_APP_URL || signInOrigin(window.location.origin);
  return new URL(setup, webOrigin).href;
}

export async function openComputerSetup(driveId: string) {
  if (await tryOpenDesktopPairing(window.electron, driveId)) return true;
  window.location.assign(computerSetupUrl(driveId));
  return false;
}
