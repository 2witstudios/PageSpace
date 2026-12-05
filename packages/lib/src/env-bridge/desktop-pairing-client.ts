import { desktopPairingId, type DesktopPairingBrowserHandoff, type DesktopPairingSurface } from './desktop-pairing';

export interface DesktopPairingClient {
  platform: string;
  appVariant?: string;
  localBridge?: { openSetup(driveId: string, surface?: DesktopPairingSurface): Promise<boolean | DesktopPairingBrowserHandoff> };
}

export const LOCAL_ENV_CLI_SETUP = 'https://github.com/2witstudios/PageSpace/blob/master/packages/cli/README.md#pagespace-env--this-machine-as-a-local-environment';

export function desktopPairingUnavailable(client: DesktopPairingClient | undefined): string | null {
  if (!client) return null;
  if ((client.platform !== 'darwin' && client.platform !== 'win32') || (client.appVariant && client.appVariant !== 'pagespace')) {
    return 'Native computer pairing requires PageSpace Desktop on Windows or macOS 15.4 or later. Use the PageSpace CLI on this computer.';
  }
  if (!client.localBridge) {
    return 'This version of PageSpace Desktop cannot pair. Install a release with computer pairing support when available, or use the PageSpace CLI.';
  }
  return null;
}

export async function withPairingDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Pairing operation timed out.');
      error.name = 'TimeoutError';
      reject(error);
      controller.abort(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([deadline, run(controller.signal)]);
  } finally {
    clearTimeout(timer);
  }
}

export async function tryOpenDesktopPairing(
  client: DesktopPairingClient | undefined,
  driveId: string,
  surface?: DesktopPairingSurface,
): Promise<boolean | DesktopPairingBrowserHandoff> {
  const bridge = client?.localBridge;
  if (!bridge || desktopPairingUnavailable(client)) return false;
  try {
    return await withPairingDeadline(() => surface ? bridge.openSetup(driveId, surface) : bridge.openSetup(driveId), 20_000);
  } catch {
    return false;
  }
}

/**
 * Issue a Desktop pairing request (LEN-5). Nothing is asked of the owner but
 * being signed in: the server ties the request to the session and the CSRF
 * token, and the device code links the browser to the app. Until 2026-12 this
 * also ran a passkey step-up first; the founder ruled that out of the flow of
 * work, so an owner with no passkey registers one never and pairs anyway.
 * `issue` gets an abort signal bounded by the deadline; it returns the request
 * identifier Desktop's deep link carries, or nothing when there is none.
 */
export async function requestDesktopPairing({
  issue,
}: {
  issue(signal: AbortSignal): Promise<{ requestId: string } | void>;
}): Promise<{ requestId?: string; message?: string }> {
  try {
    const result = await withPairingDeadline((signal) => issue(signal), 15_000);
    return result ? { requestId: desktopPairingId.parse(result.requestId) } : {};
  } catch (cause) {
    return { message: cause instanceof Error && cause.name === 'TimeoutError'
      ? 'Creating the Desktop pairing request timed out. Check your connection and try again.'
      : 'Could not complete the Desktop pairing request. Check your connection and drive access, then try again.' };
  }
}
