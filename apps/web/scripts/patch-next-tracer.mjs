// Makes Next's file tracer parse each package.json once per trace instead of once per import.
//
// "Collecting build traces" resolves every import in our server files, and the tracer read and parsed the
// package's whole package.json again each time: @pagespace/lib's 35,000 times in one build, thousands of
// copies alive at once. That ran builds out of memory. Neither Next nor the tracer has an option for it.
//
// `build` runs this before `next build`. It replaces one function and needs an exact match, so a Next upgrade
// that changes that function stops the build here: read the new getPkgCfg, then update ORIGINAL, or delete
// this script if the tracer now caches. next-ws patches Next too (`prepare`), in other files.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const ORIGINAL =
  'async function getPkgCfg(e,t){const r=await t.readFile(e+s.sep+"package.json");if(r){try{return JSON.parse(r.toString())}catch(e){}}return undefined}';
// `t` is the job of one trace, so nothing outlives it. Only a parsed manifest is kept: a missing or unreadable
// one is asked for again next time, as before. Callers share the object, and only read it.
const PATCHED =
  'async function getPkgCfg(e,t){const c=t.pkgCfgCache??=new Map;let p=c.get(e);if(!p){p=readPkgCfg(e,t);c.set(e,p);' +
  'p.then((r=>{if(r===undefined)c.delete(e)}),(()=>c.delete(e)))}return p}' +
  ORIGINAL.replace('getPkgCfg', 'readPkgCfg');

const occurs = (source, text) => source.split(text).length - 1;

// A path argument is for the tests.
const file = process.argv[2] ?? createRequire(import.meta.url).resolve('next/dist/compiled/@vercel/nft/index.js');
const source = readFileSync(file, 'utf8');

if (occurs(source, PATCHED) === 1) {
  console.log('Next tracer: already parses each package.json once');
} else if (occurs(source, ORIGINAL) === 1) {
  // Renamed over the original, never written in place: bun can hard-link the installed file to its shared
  // cache, and a build that is interrupted, or running beside another, must not leave half a file.
  const next = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(next, source.replace(ORIGINAL, () => PATCHED));
    renameSync(next, file);
  } finally {
    rmSync(next, { force: true });
  }
  console.log('Next tracer: patched to parse each package.json once');
} else {
  console.error(
    `Next tracer: getPkgCfg in ${file} is not the version this patch was written for, probably because Next was upgraded. ` +
      'See apps/web/scripts/patch-next-tracer.mjs.',
  );
  process.exit(1);
}
