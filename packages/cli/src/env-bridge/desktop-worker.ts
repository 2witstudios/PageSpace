import { realpathSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { createDesktopEnvConnectHandler } from '../commands/env/connect.js';
import type { MachineHostCredential } from '../credentials/serialize.js';
import type { ServerPolicy } from './lib-core.js';
import { createDesktopFsRunner } from './desktop-fs-runner.js';

type Launch = {
  host: string;
  ownerId: string;
  credential: MachineHostCredential;
  operationLimit: ServerPolicy;
  root: string;
  rootDevice: string;
  rootInode: string;
  nativeHelper: string;
};

function approvedRootAvailable({ root, rootDevice, rootInode }: Launch) {
  try {
    const stat = statSync(root, { bigint: true });
    return stat.isDirectory() && String(stat.dev) === rootDevice && String(stat.ino) === rootInode && realpathSync(root) === root;
  } catch {
    return false;
  }
}

export function runDesktopWorker() {
  // Only a parent with a private IPC channel can supply an enrollment.
  if (!process.send || process.platform !== 'darwin') process.exit(1);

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
    if (!approvedRootAvailable(launch)) {
      process.send?.('folder_unavailable');
      process.exitCode = 1;
      process.removeListener('disconnect', stop);
      process.disconnect?.();
      return;
    }
    const { host, credential, operationLimit } = launch;
    const { root, rootDevice, rootInode, nativeHelper } = launch;
    let folderUnavailable = false;
    const isApprovedRootAvailable = () => {
      if (folderUnavailable) return false;
      if (approvedRootAvailable(launch)) return true;
      folderUnavailable = true;
      if (process.connected) process.send?.('folder_unavailable');
      return false;
    };
    setInterval(isApprovedRootAvailable, 5_000).unref();
    const policy = {
      mode: 'ask', principals: [launch.ownerId], roots: [launch.root], envAllowlist: [],
      ops: operationLimit.ops.filter((op) => op === 'fs_read' || op === 'fs_write'),
    };
    const connect = createDesktopEnvConnectHandler({
      // The policy is the approved Keychain record. Never consult the CLI's policy.
      openPolicy: () => ({ content: JSON.stringify(policy), uid: userInfo().uid, mode: 0o600 }),
      createFsRunner: () => createDesktopFsRunner(nativeHelper, { root, rootDevice, rootInode }, fileOperations.signal),
      // The worker holds the key in memory, with the main process owning Keychain.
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
        operationLimit,
        isApprovedRootAvailable,
        onStatus: (status) => { if (process.connected) process.send?.(status); },
      },
    });
    const context = { stderr: { write: () => {} }, env: process.env, isTTY: false };
    void connect(context, { args: [credential.enrollmentId], flags: { host } })
      .then((code) => { if (code !== 0) process.exit(code); })
      .catch(() => process.exit(1));
  });
}
