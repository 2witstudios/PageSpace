import { realpathSync, statSync } from 'node:fs';
import { createDesktopEnvConnectHandler } from '../commands/env/connect.js';
import type { MachineHostCredential } from '../credentials/serialize.js';
import { createDesktopFsRunner } from './desktop-fs-runner.js';

/**
 * What Desktop main sends the worker when it forks it (LEN-7, LEN-10). It
 * carries NO operation limit: the access level alone decides what this
 * computer may do. A computer paired before levels existed is not connected
 * until its owner has chosen a level in the one dialog Desktop shows on the
 * next connect, so the worker is never forked for one that has none. Desktop
 * builds from before access levels enforce their three switches in the worker
 * bundled with them.
 */
type Launch = {
  host: string;
  ownerId: string;
  credential: MachineHostCredential;
  root: string;
  rootDevice: string;
  rootInode: string;
  nativeHelper: string;
  windowsRootId?: string;
};

function approvedRootAvailable({ root, rootDevice, rootInode }: Launch) {
  try {
    const stat = statSync(root, { bigint: true });
    const real = process.platform === 'win32' ? realpathSync.native(root) : realpathSync(root);
    return stat.isDirectory() && String(stat.dev) === rootDevice && String(stat.ino) === rootInode && real === root;
  } catch {
    return false;
  }
}

export function runDesktopWorker() {
  // Only a parent with a private IPC channel can supply an enrollment.
  if (!process.send || (process.platform !== 'darwin' && process.platform !== 'win32')) process.exit(1);

  let shutdown: () => void = () => process.exit(0);
  const fileOperations = new AbortController();
  const stop = () => {
    fileOperations.abort();
    shutdown();
  };
  process.once('disconnect', stop);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);

  process.once('message', (launch: Launch) => {
    if ((process.platform === 'win32' && !launch.windowsRootId) || !approvedRootAvailable(launch)) {
      process.send?.('folder_unavailable');
      process.exitCode = 1;
      process.removeListener('disconnect', stop);
      process.disconnect?.();
      return;
    }
    const { host, credential } = launch;
    const { root, rootDevice, rootInode, nativeHelper, windowsRootId } = launch;
    let folderUnavailable = false;
    const isApprovedRootAvailable = () => {
      if (folderUnavailable) return false;
      if (approvedRootAvailable(launch)) return true;
      folderUnavailable = true;
      if (process.connected) process.send?.('folder_unavailable');
      return false;
    };
    setInterval(isApprovedRootAvailable, 5_000).unref();
    /**
     * The Desktop worker has no policy file: this synthesized policy IS the
     * owner's say, and it pre-approves every operation. What the computer may
     * actually do is then the ACCESS LEVEL's decision, made per request in the
     * pure core (LEN-7): Ask me (the default) asks for each command and
     * terminal; Files only refuses them; Full access lets them through. So at
     * Full access a Desktop-paired computer really runs commands with no card
     * (LEN-9) — which the old three switches could never allow.
     */
    const policy = {
      mode: 'ask', principals: [launch.ownerId], roots: [launch.root], envAllowlist: [],
      ops: ['fs_read', 'fs_write', 'exec', 'pty_open'],
    };
    const connect = createDesktopEnvConnectHandler({
      createFsRunner: () => createDesktopFsRunner(nativeHelper, { root, rootDevice, rootInode, windowsRootId }, fileOperations.signal),
      // The worker holds the key in memory, with the main process owning encrypted storage.
      createCredentialStore: () => ({
        get: async () => credential,
        delete: async () => undefined,
        set: async () => { throw new Error('The Desktop main process owns the device key'); },
        list: async () => [],
      }),
      onSignal: (handler) => { shutdown = () => handler('Desktop shutdown'); },
      exit: (code) => {
        fileOperations.abort();
        process.exit(code);
      },
      desktop: {
        policyContent: JSON.stringify(policy),
        isApprovedRootAvailable,
        onStatus: (status) => { if (process.connected) process.send?.(status); },
        // 'exit' also fires on an uncaught exception, so a crashing worker takes its commands and terminals with it.
        onRunning: (endAll) => { process.once('exit', endAll); },
      },
    });
    // Desktop pipes stderr into its rotating bridge log, so why a worker stopped survives the worker.
    const context = { stderr: { write: (chunk: string) => process.stderr.write(chunk) }, env: process.env, isTTY: false };
    void connect(context, { args: [credential.enrollmentId], flags: { host } })
      .then((code) => { if (code !== 0) process.exit(code); })
      .catch(() => process.exit(1));
  });
}
