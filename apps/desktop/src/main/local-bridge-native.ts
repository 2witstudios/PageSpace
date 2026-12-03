import { app } from 'electron';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

async function nativeBridge(args: string[], data: string | undefined, timeout: number, reason: string): Promise<string | null> {
  const executable = app.isPackaged
    ? join(process.resourcesPath, 'local-bridge', 'native-support')
    : join(app.getAppPath(), 'build', 'local-bridge', 'native-support');

  return new Promise((resolve, reject) => {
    const tool = spawn(executable, args, { stdio: ['pipe', 'pipe', 'ignore'] });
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
