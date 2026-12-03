import { signInOrigin } from '@/lib/auth/sign-in-url';

export async function openComputerSetup(driveId: string) {
  const setup = `/settings/local-envs/connect?drive=${encodeURIComponent(driveId)}`;
  if (await window.electron?.localBridge?.openSetup(driveId).catch(() => false)) return;
  const webOrigin = process.env.NEXT_PUBLIC_WEB_APP_URL || signInOrigin(window.location.origin);
  window.location.assign(new URL(setup, webOrigin).href);
}
