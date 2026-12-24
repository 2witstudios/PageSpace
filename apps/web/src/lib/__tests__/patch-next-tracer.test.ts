// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire, Module } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

const webRoot = resolve(__dirname, '../../..');
const script = join(webRoot, 'scripts/patch-next-tracer.mjs');
const installed = createRequire(join(webRoot, 'package.json')).resolve('next/dist/compiled/@vercel/nft/index.js');

type Options = { base: string; readFile?: (path: string) => Promise<string | null> };
type Trace = { fileList: Set<string>; warnings: Set<Error> };
type NodeFileTrace = (files: string[], options: Options) => Promise<Trace>;

const run = (file: string) =>
  new Promise<{ code: number | null; output: string }>((done) => {
    const child = spawn(process.execPath, [script, file]);
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('close', (code) => done({ code, output }));
  });

/** Loads a copy of the tracer as if it were the installed file, so it finds Next's other modules. */
const load = (file: string): NodeFileTrace => {
  const tracer = new Module(installed) as Module & { _compile: (code: string, path: string) => void; paths: string[] };
  tracer.filename = installed;
  tracer.paths = (Module as unknown as { _nodeModulePaths: (dir: string) => string[] })._nodeModulePaths(dirname(installed));
  tracer._compile(readFileSync(file, 'utf8'), installed);
  return (tracer.exports as { nodeFileTrace: NodeFileTrace }).nodeFileTrace;
};

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object') Object.values(Object.freeze(value)).forEach(deepFreeze);
  return value;
};

describe('patch-next-tracer', () => {
  let dir: string;
  let copy: string;
  // The installed file may already be patched, by a build in this checkout. Tests start from the original.
  const original = readFileSync(installed, 'utf8').replace(
    /async function getPkgCfg\(e,t\)\{const c=t\.pkgCfgCache.*?async function readPkgCfg/,
    'async function getPkgCfg',
  );

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'next-tracer-')));
    copy = join(dir, 'nft.js');
    writeFileSync(copy, original);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('given the tracer of the installed Next, should patch it, and change nothing the second time', async () => {
    expect(await run(copy)).toEqual({ code: 0, output: 'Next tracer: patched to parse each package.json once\n' });
    const patched = readFileSync(copy, 'utf8');
    const { ino } = statSync(copy);
    expect(patched).not.toBe(original);

    expect(await run(copy)).toEqual({ code: 0, output: 'Next tracer: already parses each package.json once\n' });
    expect(readFileSync(copy, 'utf8')).toBe(patched);
    expect(statSync(copy).ino).toBe(ino);
  });

  it('given a tracer it does not know, should exit 1, say why, and leave the file alone', async () => {
    const changed = original.replace('async function getPkgCfg(e,t){', 'async function getPkgCfg(e,t,n){');
    writeFileSync(copy, changed);
    const { code, output } = await run(copy);
    expect(code).toBe(1);
    expect(output).toContain('is not the version this patch was written for');
    expect(output).toContain('apps/web/scripts/patch-next-tracer.mjs');
    expect(readFileSync(copy, 'utf8')).toBe(changed);
  });

  it('given a file hard-linked to a shared cache, should leave the cache as it was', async () => {
    const cached = join(dir, 'cached.js');
    linkSync(copy, cached);
    await run(copy);
    expect(readFileSync(copy, 'utf8')).not.toBe(original);
    expect(readFileSync(cached, 'utf8')).toBe(original);
  });

  it('given several builds starting at once, should leave one whole patched file and nothing else', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => run(copy)));
    expect(results.map(({ code }) => code)).toEqual([0, 0, 0, 0, 0, 0]);
    expect((await run(copy)).output).toContain('already parses');
    expect(readdirSync(dir)).toEqual(['nft.js']);
  });

  describe('tracing', () => {
    let app: string;
    let files: string[];
    const manifest = () => join(app, 'node_modules/shared/package.json');
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(app, path)), { recursive: true });
      writeFileSync(join(app, path), text);
    };

    beforeEach(() => {
      app = join(dir, 'app');
      const names = Array.from({ length: 20 }, (_, i) => `part-${i}`);
      write('package.json', '{"name":"app","imports":{"#own":"./own.js"}}');
      write('own.js', '');
      write('node_modules/shared/package.json', JSON.stringify({
        name: 'shared',
        exports: Object.fromEntries(names.map((name) => [`./${name}`, `./dist/${name}.js`])),
      }));
      names.forEach((name) => {
        write(`node_modules/shared/dist/${name}.js`, '');
        write(`${name}.js`, `require('shared/${name}'); require('#own'); require('missing')`);
      });
      files = names.map((name) => join(app, `${name}.js`));
    });

    const trace = async (tracer: string, onManifest?: (read: number) => void) => {
      let reads = 0;
      const result = await load(tracer)(files, {
        base: app,
        readFile: async (path) => {
          if (path === manifest()) onManifest?.(++reads);
          try { return readFileSync(path, 'utf8'); } catch { return null; }
        },
      });
      return { files: [...result.fileList].sort(), warnings: [...result.warnings].map(({ message }) => message).sort(), reads };
    };

    it('given many imports of one package, should list the same files and read its package.json once', async () => {
      const before = await trace(copy, () => {});
      await run(copy);
      const after = await trace(copy, () => {});

      expect(before.files).toContain(relative(app, join(app, 'node_modules/shared/dist/part-7.js')));
      expect(before.files).toContain('own.js');
      expect(before.warnings).toHaveLength(20);
      expect({ files: after.files, warnings: after.warnings }).toEqual({ files: before.files, warnings: before.warnings });
      expect([before.reads, after.reads]).toEqual([20, 1]);
    });

    it('given the parsed package.json cannot be changed, should trace the same: callers only read it', async () => {
      const before = await trace(copy);
      await run(copy);
      const parse = JSON.parse;
      let frozen = 0;
      vi.spyOn(JSON, 'parse').mockImplementation((text: string) => {
        const value = parse(text);
        if (value?.name !== 'shared' && value?.name !== 'app') return value;
        frozen += 1;
        return deepFreeze(value);
      });
      const after = await trace(copy);
      vi.restoreAllMocks();
      expect(frozen).toBeGreaterThanOrEqual(2);
      expect({ files: after.files, warnings: after.warnings }).toEqual({ files: before.files, warnings: before.warnings });
    });

    it('given a read that fails or finds nothing, should ask again and not remember it', async () => {
      await run(copy);
      const text = readFileSync(manifest(), 'utf8');
      const answers: (() => string | null)[] = [
        () => { throw new Error('EMFILE'); },
        () => null,
        () => text.slice(0, 40),
        () => text,
      ];
      let reads = 0;
      const readFile = async (path: string) => {
        if (path === manifest()) return answers[Math.min(reads++, answers.length - 1)]();
        try { return readFileSync(path, 'utf8'); } catch { return null; }
      };
      // One import after another in a single trace: each file requires the next.
      files.forEach((file, i) => writeFileSync(file, `require('shared/part-${i}');${i < files.length - 1 ? `require('./part-${i + 1}.js')` : ''}`));
      const result = await load(copy)([files[0]], { base: app, readFile });
      expect(reads).toBe(4);
      expect([...result.fileList]).toContain('node_modules/shared/dist/part-19.js');
    });
  });
});
