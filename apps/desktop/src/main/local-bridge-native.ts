import { app } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { z } from 'zod';
import type { desktopConsentContent } from '@pagespace/lib/env-bridge/desktop-pairing';

const tools = new Set<ChildProcess>();
let shuttingDown = false;

export async function stopNativeBridgeTools() {
  shuttingDown = true;
  await Promise.all(Array.from(tools, (tool) => new Promise<void>((resolve) => {
    tool.once('close', () => resolve());
    tool.kill('SIGKILL');
  })));
}

export function localBridgeNativeExecutable() {
  const file = process.platform === 'win32' ? 'native-support.exe' : 'native-support';
  return app.isPackaged
    ? join(process.resourcesPath, 'local-bridge', file)
    : join(app.getAppPath(), 'build', 'local-bridge', file);
}

async function nativeBridge(args: string[], data: string | undefined, timeout: number, reason: string): Promise<string | null> {
  if (shuttingDown) throw new Error(reason);

  return new Promise((resolve, reject) => {
    const tool = spawn(localBridgeNativeExecutable(), args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    tools.add(tool);
    const chunks: Buffer[] = [];
    let length = 0;
    const deadline = setTimeout(() => tool.kill('SIGKILL'), timeout);
    tool.stdin.on('error', () => undefined);
    tool.stdout.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > 131_072) tool.kill('SIGKILL');
      else chunks.push(chunk);
    });
    tool.once('error', () => reject(new Error(reason)));
    tool.once('close', (code) => {
      tools.delete(tool);
      clearTimeout(deadline);
      if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
      else if (code === 2) resolve(null);
      else reject(new Error(reason));
    });
    tool.stdin.end(data);
  });
}

export async function bridgeKeychain(action: 'read' | 'read-quiet' | 'write' | 'update' | 'delete', envId: string, data?: string) {
  const result = await nativeBridge([action, envId], data, 30_000, 'Unlock macOS Keychain to connect this computer.');
  if (action === 'update' && result === null) throw new Error('The Desktop pairing is missing from macOS Keychain.');
  return result;
}

/**
 * The ONE consent dialog (LEN-10), drawn natively: the account, the deployment,
 * the drive and the folder, the three levels with Ask me selected, and — when
 * the owner picks Full access — one confirmation carrying the warning. The
 * words come from the shared library, so they are the same ones Windows and
 * the web show. Exit 2 (the owner cancelled) reads as `null`.
 */
export function bridgeConsent(content: ReturnType<typeof desktopConsentContent>) {
  return nativeBridge(['confirm'], JSON.stringify(content), 5 * 60_000, 'PageSpace could not display the connection consent.');
}

export async function windowsBridgeRootId(root: string) {
  const result = await nativeBridge(['identify'], root, 5_000, 'PageSpace could not verify the project folder.');
  return result && /^[0-9a-f]{48}$/.test(result) ? result : null;
}

const macRootId = z.object({ device: z.string().min(1), inode: z.string().min(1), volume: z.string().min(1).optional() });

/** The macOS folder at `root`: its volume's UUID (when it has one), device number and inode; `null` when no folder is there. */
export async function macBridgeRootId(root: string) {
  const result = await nativeBridge(['identify'], root, 5_000, 'PageSpace could not verify the project folder.');
  return result === null ? null : macRootId.parse(JSON.parse(result));
}
