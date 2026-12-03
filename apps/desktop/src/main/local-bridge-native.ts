import { app } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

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
  return app.isPackaged
    ? join(process.resourcesPath, 'local-bridge', 'native-support')
    : join(app.getAppPath(), 'build', 'local-bridge', 'native-support');
}

async function nativeBridge(args: string[], data: string | undefined, timeout: number, reason: string): Promise<string | null> {
  if (shuttingDown) throw new Error(reason);

  return new Promise((resolve, reject) => {
    const tool = spawn(localBridgeNativeExecutable(), args, { stdio: ['pipe', 'pipe', 'ignore'] });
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

export function bridgeKeychain(action: 'read' | 'write' | 'delete', envId: string, data?: string) {
  return nativeBridge([action, envId], data, 30_000, 'Unlock macOS Keychain to connect this computer.');
}

export function bridgeConsent(details: { account: string; origin: string; drive: string; folder: string }) {
  return nativeBridge(['confirm'], JSON.stringify(details), 5 * 60_000, 'PageSpace could not display the connection permissions.');
}
