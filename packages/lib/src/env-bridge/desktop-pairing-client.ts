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

export async function requestDesktopPairing({
  verify, issue, onVerified,
}: {
  verify(signal: AbortSignal): Promise<string>;
  issue(stepUpToken: string, signal: AbortSignal): Promise<{ requestId: string } | void>;
  onVerified(): void;
}): Promise<{ requestId?: string; message?: string; showAccountSettings?: boolean }> {
  try {
    const stepUpToken = await withPairingDeadline(verify, 90_000);
    onVerified();
    try {
      const result = await withPairingDeadline((signal) => issue(stepUpToken, signal), 15_000);
      return result ? { requestId: desktopPairingId.parse(result.requestId) } : {};
    } catch (cause) {
      return { message: cause instanceof Error && cause.name === 'TimeoutError'
        ? 'Creating the Desktop pairing request timed out. Check your connection and try again.'
        : 'Could not complete the Desktop pairing request. Check your connection and drive access, then try again.' };
    }
  } catch (cause) {
    const reason = cause instanceof Error || cause instanceof DOMException ? cause : null;
    if (reason?.message === 'no_passkey') {
      return { message: 'Add a PageSpace passkey to connect this computer.', showAccountSettings: true };
    }
    if (reason?.name === 'NotAllowedError' || reason?.name === 'AbortError') {
      return {
        message: 'We couldn’t use a passkey for this PageSpace account. Try again from the browser or device where you saved it, or add a passkey in Account settings.',
        showAccountSettings: true,
      };
    }
    return { message: reason?.name === 'TimeoutError'
      ? 'Passkey verification timed out. Check your connection and try again.'
      : 'Could not verify your passkey. Try again from a browser that can access your PageSpace passkey.' };
  }
}
