import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { build } from 'esbuild';

if (process.argv.includes('--win') && process.platform !== 'win32') {
  throw new Error('Build the Windows installer on Windows with the Visual C++ tools.');
}

if (process.platform === 'darwin' || process.platform === 'win32') {
  const desktop = fileURLToPath(new URL('..', import.meta.url));
  const output = path.join(desktop, 'build/local-bridge');
  mkdirSync(output, { recursive: true });
  await build({
    entryPoints: [path.join(desktop, 'src/local-bridge/index.mjs')],
    outfile: path.join(output, 'bridge.cjs'),
    platform: 'node',
    format: 'cjs',
    bundle: true,
    legalComments: 'none',
    target: 'node20',
    external: ['@lydell/node-pty', '@napi-rs/keyring', 'bufferutil', 'utf-8-validate'],
    alias: { '@pagespace/lib': path.resolve(desktop, '../../packages/lib/src') },
  });
  if (process.platform === 'win32') {
    execFileSync('cl.exe', [
      '/nologo', '/std:c++17', '/EHsc', '/O2', '/MT',
      path.join(desktop, 'src/local-bridge/native-support-windows.cpp'),
      '/Fe:native-support.exe', 'Crypt32.lib',
    ], { cwd: output, stdio: 'inherit' });
  } else {
    const binaries = ['arm64', 'x86_64'].map((arch) => {
      const binary = path.join(output, `native-support-${arch}`);
      execFileSync('xcrun', [
        'swiftc', '-target', `${arch}-apple-macos11`, '-O',
        path.join(desktop, 'src/local-bridge/native-support.swift'), '-o', binary,
      ], { stdio: 'inherit' });
      return binary;
    });
    execFileSync('xcrun', ['lipo', '-create', ...binaries, '-output', path.join(output, 'native-support')], { stdio: 'inherit' });
  }
}
