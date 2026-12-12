import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { APP_VARIANTS, resolveAppIdentity, type AppVariant } from '../../shared/app-identity';
import { outRootFor } from '../../shared/out-root';

/**
 * The app identity exists twice by necessity: once in TypeScript, where the
 * running shell reads it, and once in the electron-builder configs, which
 * decide what the installer is called and which scheme the OS registers.
 * Nothing at build time reconciles them — a coder build with PageSpace's appId
 * would install over PageSpace and inherit its userData, and the mistake would
 * only surface on a user's machine.
 *
 * These assertions are that reconciliation. Read as JSON rather than imported,
 * so the configs stay plain electron-builder input with no toolchain of their
 * own.
 */
const ROOT = join(__dirname, '..', '..', '..');

const CONFIG_FILES: Record<AppVariant, string> = {
  pagespace: 'electron-builder.pagespace.json',
  coder: 'electron-builder.coder.json',
};

function readConfig(file: string): Record<string, any> {
  return JSON.parse(readFileSync(join(ROOT, file), 'utf8'));
}

const pkg = readConfig('package.json');

/** Where a config reads its main-process bundle from on disk. */
function sourceRoot(config: Record<string, any>): string {
  const entry = config.files.find(
    (f: unknown) => typeof f === 'object' && f !== null && 'from' in (f as object),
  );
  return entry ? entry.from : 'out';
}

/** Every on-disk directory a config reads from. */
function sourceRoots(config: Record<string, any>): string[] {
  return config.files.map((f: unknown) =>
    typeof f === 'string' ? f.split('/')[0] : (f as { from: string }).from,
  );
}

/** Where the bundle lands inside the asar. */
function packagedRoots(config: Record<string, any>): string[] {
  return config.files.flatMap((f: unknown) =>
    typeof f === 'string'
      ? (f.startsWith('out') ? [f.split('/')[0]] : [])
      : [(f as { to?: string; from: string }).to ?? (f as { from: string }).from],
  );
}

const configs = Object.fromEntries(
  APP_VARIANTS.map((variant) => [variant, readConfig(CONFIG_FILES[variant])]),
) as Record<AppVariant, Record<string, any>>;

describe.each(APP_VARIANTS)('the %s packaging config', (variant) => {
  const config = configs[variant];
  const identity = resolveAppIdentity(variant);

  it('shares the base config rather than restating it', () => {
    expect(config.extends).toBe('./electron-builder.base.json');
  });

  it('packages under the identity appId and product name', () => {
    expect(config.appId).toBe(identity.appId);
    expect(config.productName).toBe(identity.productName);
  });

  it('registers exactly the identity protocol scheme', () => {
    expect(config.protocols).toHaveLength(1);
    expect(config.protocols[0].schemes).toEqual([identity.protocolScheme]);
  });

  it('ships the icons the running app also loads', () => {
    expect(config.mac.icon).toBe(`${identity.iconDir}/icon.icns`);
    expect(config.win.icon).toBe(`${identity.iconDir}/icon.ico`);
    expect(config.linux.icon).toBe(`${identity.iconDir}/icon.png`);
  });

  it('packages a bundle where package.json says the entry point is', () => {
    // Both apps ship the same package.json, so both must land their bundle at
    // the `main` path it declares. The coder build gets there by remapping its
    // own source tree — deliberately NOT via electron-builder's
    // `extraMetadata`, which rewrites the source package.json in place and
    // would leave the repo pointing at out-coder.
    expect(config.extraMetadata).toBeUndefined();
    const entryRoot = pkg.main.split('/')[0];
    expect(packagedRoots(config)).toEqual([entryRoot]);
  });
});

describe('the two packaging configs', () => {
  const [pagespace, coder] = [configs.pagespace, configs.coder];

  // The identity is baked into the JS bundle, so reading from a shared tree
  // means one app's installer can wrap the other app's code. They land at the
  // same path inside the asar; what must differ is where they read from.
  it('never read from the same bundle directory', () => {
    const roots = APP_VARIANTS.map((variant) => sourceRoot(configs[variant]));
    expect(new Set(roots).size).toBe(APP_VARIANTS.length);

    for (const [a, b] of [[pagespace, coder], [coder, pagespace]] as const) {
      expect(sourceRoots(a)).not.toContain(sourceRoot(b));
    }
  });

  it('never write to the same output directory', () => {
    expect(pagespace.directories.output).not.toBe(coder.directories.output);
  });

  it('leaves notarization and publishing to PageSpace alone', () => {
    // Coder is a local build with no release channel; notarizing it would fail
    // and publishing it has nowhere to go.
    expect(pagespace.mac.notarize).toBe(true);
    expect(pagespace.publish.provider).toBe('github');

    expect(coder.mac.notarize).toBe(false);
    expect(coder.publish).toBeNull();
  });

  it('ad-hoc signs coder rather than reaching for a real certificate', () => {
    // `identity: null` would skip bundle signing outright, and an unsigned
    // bundle does not launch on Apple Silicon. Disabling discovery instead
    // gets an ad-hoc signature, without letting a certificate that happens to
    // be in the keychain sign a local build.
    expect(coder.mac.identity).toBeUndefined();
    for (const [name, script] of Object.entries<string>(pkg.scripts)) {
      if (!name.startsWith('package:coder')) continue;
      expect(script).toContain('CSC_IDENTITY_AUTO_DISCOVERY=false');
    }
  });

  it('points every coder script at the coder config, and no other', () => {
    for (const [name, script] of Object.entries<string>(pkg.scripts)) {
      if (!name.startsWith('package')) continue;
      const expected = name.startsWith('package:coder')
        ? 'electron-builder.coder.json'
        : 'electron-builder.pagespace.json';
      expect(script).toContain(`--config ${expected}`);
    }
  });

  it('shares the mac entitlements instead of duplicating them', () => {
    const base = readConfig('electron-builder.base.json');
    expect(base.mac.entitlements).toBe('build/entitlements.mac.plist');
    expect(base.mac.entitlementsInherit).toBe('build/entitlements.mac.inherit.plist');
    for (const config of [pagespace, coder]) {
      expect(config.mac.entitlements).toBeUndefined();
      expect(config.mac.entitlementsInherit).toBeUndefined();
    }
  });
});

/**
 * One layer below the packaging configs, and the same class of bug.
 *
 * `electron-vite dev` launches Electron with entry `.`, which resolves through
 * package.json's single `main`. A variant that only redirects `outDir` would
 * therefore compile the coder bundle and then run the PageSpace one — and since
 * `setupProtocolClient` claims the scheme of whatever is actually running, a
 * coder dev session would take `pagespace://` from the installed app. The only
 * thing keeping the dev script and the vite config in agreement is this test.
 */
describe('the dev scripts', () => {
  function electronEntry(script: string): string | undefined {
    return /ELECTRON_ENTRY=(\S+)/.exec(script)?.[1];
  }

  it('runs PageSpace from the directory package.json main points at', () => {
    // No override needed: `main` already names the pagespace bundle.
    expect(electronEntry(pkg.scripts.dev)).toBeUndefined();
    expect(pkg.main.split('/')[0]).toBe(outRootFor('pagespace'));
  });

  it('runs the coder bundle, not whatever main points at', () => {
    const entry = electronEntry(pkg.scripts['dev:coder']);
    expect(entry).toBeDefined();
    expect(entry!.split('/')[0]).toBe(outRootFor('coder'));
    // The whole point: it must NOT fall through to package.json main.
    expect(entry).not.toBe(pkg.main);
    // And it must name a main-process entry, not just the directory.
    expect(entry).toBe(`${outRootFor('coder')}/main/index.js`);
  });

  it('builds and runs the same variant', () => {
    for (const script of [pkg.scripts['dev:coder'], pkg.scripts['build:coder']]) {
      expect(script).toContain('PAGESPACE_APP_VARIANT=coder');
    }
  });

  it('gives every variant its own out root, and PageSpace the one main names', () => {
    const roots = APP_VARIANTS.map(outRootFor);
    expect(new Set(roots).size).toBe(APP_VARIANTS.length);
    expect(outRootFor('pagespace')).toBe(pkg.main.split('/')[0]);
  });

  it('packages each variant from the out root its dev script runs', () => {
    // Closes the loop: vite writes outRootFor(v), dev runs it, and the
    // packaging config reads from it.
    for (const variant of APP_VARIANTS) {
      expect(sourceRoot(configs[variant])).toBe(outRootFor(variant));
    }
  });
});

/**
 * electron-builder writes every target of a platform into the same output
 * directory, so two targets that resolve to the same file name silently
 * overwrite each other — whichever builds last wins. On Windows that was the
 * portable build overwriting the NSIS installer, while `latest.yml` still
 * described the installer: every auto-update download failed its sha512/size
 * check and never reached "Update Ready".
 *
 * Resolution follows electron-builder: the target's own block (`nsis`,
 * `portable`, `dmg`, `appImage`, …), then the platform block, then the
 * top-level `artifactName`. Configs are merged the way `extends` merges them:
 * objects deep-merge, everything else is replaced by the variant.
 */
type JsonObject = { [key: string]: unknown };

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepMerge(base: JsonObject, override: JsonObject): JsonObject {
  const merged: JsonObject = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const existing = merged[key];
    merged[key] = isObject(existing) && isObject(value) ? deepMerge(existing, value) : value;
  }
  return merged;
}

function resolveExtends(file: string): JsonObject {
  const config: unknown = JSON.parse(readFileSync(join(ROOT, file), 'utf8'));
  if (!isObject(config)) throw new Error(`${file} is not a JSON object`);
  const { extends: parent, ...own } = config;
  if (typeof parent !== 'string') return own;
  return deepMerge(resolveExtends(parent), own);
}

type Platform = 'mac' | 'win' | 'linux';
const PLATFORMS: readonly Platform[] = ['mac', 'win', 'linux'];

/** The file extension each target produces, and the block that configures it. */
const TARGETS: Record<string, { ext: string; block?: string }> = {
  dmg: { ext: 'dmg', block: 'dmg' },
  zip: { ext: 'zip' },
  pkg: { ext: 'pkg', block: 'pkg' },
  nsis: { ext: 'exe', block: 'nsis' },
  portable: { ext: 'exe', block: 'portable' },
  msi: { ext: 'msi', block: 'msi' },
  appx: { ext: 'appx', block: 'appx' },
  AppImage: { ext: 'AppImage', block: 'appImage' },
  deb: { ext: 'deb', block: 'deb' },
  rpm: { ext: 'rpm', block: 'rpm' },
  snap: { ext: 'snap', block: 'snap' },
};

function targetNames(platformConfig: JsonObject): string[] {
  const targets = platformConfig.target;
  const list = Array.isArray(targets) ? targets : [targets];
  return list.map((entry: unknown) => {
    if (typeof entry === 'string') return entry;
    if (isObject(entry) && typeof entry.target === 'string') return entry.target;
    throw new Error(`unrecognised target entry: ${JSON.stringify(entry)}`);
  });
}

function stringField(block: unknown, field: string): string | undefined {
  if (!isObject(block)) return undefined;
  const value = block[field];
  return typeof value === 'string' ? value : undefined;
}

type ResolvedArtifact = { platform: Platform; target: string; file: string };

function resolveArtifacts(config: JsonObject, platform: Platform): ResolvedArtifact[] {
  const platformConfig = config[platform];
  if (!isObject(platformConfig)) return [];
  const productName = stringField(config, 'productName');
  if (!productName) throw new Error('config has no productName');

  return targetNames(platformConfig).map((target) => {
    const spec = TARGETS[target];
    if (!spec) throw new Error(`no extension known for ${platform} target "${target}"`);
    const pattern =
      (spec.block ? stringField(config[spec.block], 'artifactName') : undefined) ??
      stringField(platformConfig, 'artifactName') ??
      stringField(config, 'artifactName');
    if (!pattern) throw new Error(`${platform} target "${target}" has no artifactName`);
    const file = pattern
      .replaceAll('${productName}', productName)
      .replaceAll('${ext}', spec.ext);
    return { platform, target, file };
  });
}

describe.each(APP_VARIANTS)('the %s artifact names', (variant) => {
  const merged = resolveExtends(CONFIG_FILES[variant]);

  it.each(PLATFORMS)('never give two %s targets the same file', (platform) => {
    const artifacts = resolveArtifacts(merged, platform);
    expect(artifacts.length).toBeGreaterThan(0);
    const files = artifacts.map((a) => a.file);
    expect(new Set(files).size, `${platform}: ${JSON.stringify(artifacts)}`).toBe(files.length);
  });

  it('never give two targets on any platform the same file', () => {
    const files = PLATFORMS.flatMap((platform) => resolveArtifacts(merged, platform)).map(
      (a) => a.file,
    );
    expect(new Set(files).size).toBe(files.length);
  });
});

describe('the PageSpace Windows release', () => {
  const merged = resolveExtends(CONFIG_FILES.pagespace);
  const byTarget = Object.fromEntries(
    resolveArtifacts(merged, 'win').map((a) => [a.target, a.file]),
  );

  // latest.yml describes the NSIS build, so the installer's name is what the
  // auto-updater downloads; the portable build must sit beside it, not on it.
  it('names the installer and the portable build distinctly', () => {
    expect(byTarget.nsis).toBe('PageSpace-Setup.exe');
    expect(byTarget.portable).toBe('PageSpace-Portable.exe');
  });
});

/**
 * `@pagespace/lib`'s `exports` map points at `dist/`, which the release
 * workflow never builds — it runs `bun run --filter 'desktop' build` on a clean
 * checkout. The PR suite builds the library first, so an import the desktop
 * aliases did not cover passed CI and then broke every release platform
 * (`env-bridge/access-level`, desktop-v1.0.32). This checks every specifier in
 * `src/` against the aliases of both configs, without needing `dist/` at all.
 */
describe('the @pagespace/lib aliases', () => {
  const SRC = join(ROOT, 'src');
  const LIB_SRC = resolve(ROOT, '../../packages/lib/src');
  const SPECIFIER = /['"](@pagespace\/lib(?:\/[^'"\s]*)?)['"]/g;
  const EXTENSIONS = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];

  type Alias = { find: string | RegExp; replacement: string };

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(path);
      return /\.(ts|tsx|mts)$/.test(entry.name) ? [path] : [];
    });
  }

  function importedSpecifiers(): Map<string, string[]> {
    const found = new Map<string, string[]>();
    // Skip this file: its own example specifiers would satisfy the check below.
    for (const file of sourceFiles(SRC).filter((path) => path !== __filename)) {
      for (const match of readFileSync(file, 'utf8').matchAll(SPECIFIER)) {
        const importers = found.get(match[1]) ?? [];
        importers.push(relative(ROOT, file));
        found.set(match[1], importers);
      }
    }
    return found;
  }

  function normalizeAliases(alias: unknown): Alias[] {
    if (Array.isArray(alias)) return alias as Alias[];
    if (isObject(alias)) {
      return Object.entries(alias).map(([find, replacement]) => ({ find, replacement: String(replacement) }));
    }
    return [];
  }

  /** Vite's rule: first matching entry wins; strings match exactly or as a path prefix. */
  function applyAlias(specifier: string, aliases: Alias[]): string | undefined {
    for (const { find, replacement } of aliases) {
      if (find instanceof RegExp) {
        if (find.test(specifier)) return specifier.replace(find, replacement);
      } else if (specifier === find || specifier.startsWith(`${find}/`)) {
        return replacement + specifier.slice(find.length);
      }
    }
    return undefined;
  }

  function resolveOnDisk(path: string): string | undefined {
    return EXTENSIONS.map((ext) => path + ext).find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  }

  async function loadConfig(file: string): Promise<JsonObject> {
    // A runtime path keeps tsc from pulling the configs (and their build-tool types) into the program.
    const mod: unknown = await import(join(ROOT, file));
    if (!isObject(mod) || !isObject(mod.default)) throw new Error(`${file} has no default export`);
    return mod.default;
  }

  function aliasAt(config: JsonObject, ...keys: string[]): Alias[] {
    let node: unknown = config;
    for (const key of keys) node = isObject(node) ? node[key] : undefined;
    return normalizeAliases(node);
  }

  const specifiers = importedSpecifiers();

  it('finds the imports it is guarding', () => {
    expect(specifiers.has('@pagespace/lib/env-bridge/access-level')).toBe(true);
    expect(specifiers.has('@pagespace/lib/env-bridge/desktop-pairing')).toBe(true);
  });

  it.each([
    ['electron.vite.config.ts (main)', 'electron.vite.config.ts', ['main', 'resolve', 'alias']],
    ['electron.vite.config.ts (preload)', 'electron.vite.config.ts', ['preload', 'resolve', 'alias']],
    ['vitest.config.ts', 'vitest.config.ts', ['resolve', 'alias']],
  ] as const)('%s resolves every @pagespace/lib import to packages/lib/src', async (_label, file, keys) => {
    const aliases = aliasAt(await loadConfig(file), ...keys);
    const unresolved: string[] = [];
    for (const [specifier, importers] of specifiers) {
      const target = applyAlias(specifier, aliases);
      const onDisk = target === undefined ? undefined : resolveOnDisk(target);
      if (!onDisk || !resolve(onDisk).startsWith(LIB_SRC)) {
        unresolved.push(`${specifier} (imported by ${importers.join(', ')}) -> ${target ?? 'no alias'}`);
      }
    }
    expect(unresolved).toEqual([]);
  });
});
