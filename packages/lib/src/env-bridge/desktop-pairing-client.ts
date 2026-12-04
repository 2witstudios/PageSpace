interface DesktopPairingClient {
  platform: string;
  appVariant?: string;
  localBridge?: { openSetup(driveId: string): Promise<boolean> };
}

export const LOCAL_ENV_CLI_SETUP = 'https://github.com/2witstudios/PageSpace/blob/master/packages/cli/README.md#pagespace-env--this-machine-as-a-local-environment';

export function desktopPairingUnavailable(client: DesktopPairingClient | undefined): string | null {
  if (!client) return null;
  if (client.platform !== 'darwin' || (client.appVariant && client.appVariant !== 'pagespace')) {
    return 'Native computer pairing requires PageSpace Desktop on macOS 15.4 or later. Use the PageSpace CLI on this computer.';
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
): Promise<boolean> {
  const bridge = client?.localBridge;
  if (!bridge || desktopPairingUnavailable(client)) return false;
  try {
    return await withPairingDeadline(() => bridge.openSetup(driveId), 5_000);
  } catch {
    return false;
  }
}
