import { IMAGO_HOME_PATH } from '@pagespace/lib/imago/imago-routes';

/** Where a signed-in user lands after a signed-out or edge auth flow (email verified, passkey setup). */
export function authHomePath(): string {
  return IMAGO_HOME_PATH;
}
