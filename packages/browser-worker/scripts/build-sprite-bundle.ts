/**
 * Builds the browser worker as ONE file for a Sprite (`dist-sprite/worker.mjs`)
 * and its manifest (`dist-sprite/worker.json`): the bundle's digest names the
 * install directory in the Sprite, and the exact playwright-core it was built
 * against is the one the Sprite installs. playwright-core stays external — it
 * ships its own browser-download CLI and is installed beside the bundle.
 *
 *   bun run build:sprite-bundle
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist-sprite');

const result = await Bun.build({
  entrypoints: [join(root, 'src/standalone-browser-worker.ts')],
  target: 'node',
  format: 'esm',
  minify: false,
  external: ['playwright-core'],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
const code = new Uint8Array(await result.outputs[0]!.arrayBuffer());
const require = createRequire(join(root, 'package.json'));
const { version: playwrightVersion } = JSON.parse(await readFile(require.resolve('playwright-core/package.json'), 'utf8')) as { version: string };
const version = createHash('sha256').update(code).update(`\0playwright-core@${playwrightVersion}`).digest('hex').slice(0, 32);

await mkdir(out, { recursive: true });
await writeFile(join(out, 'worker.mjs'), code);
await writeFile(join(out, 'worker.json'), `${JSON.stringify({ version, playwrightVersion }, null, 2)}\n`);
console.log(`browser worker bundle ${version}: ${code.byteLength} bytes, playwright-core@${playwrightVersion}`);
