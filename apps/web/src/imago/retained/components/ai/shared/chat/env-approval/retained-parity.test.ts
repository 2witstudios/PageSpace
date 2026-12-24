/**
 * LEN-40: the approval card's wire contract is not copied. Both `env-approval-tools.ts` re-export
 * `@pagespace/lib/env-bridge/approval-wire`; this checks that the retained one hands out exactly those
 * objects and declares none of its own. A failure means: change `approval-wire.ts`, not this test.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as wire from '@pagespace/lib/env-bridge/approval-wire';
import * as retainedTools from '@/imago/retained/lib/ai/tools/env-approval-tools';

const repoRoot = path.resolve(__dirname, '../../../../../../../../../..');
const read = (relative: string) => readFileSync(path.join(repoRoot, relative), 'utf8');

describe('the approval wire contract', () => {
  it('the retained env-approval-tools exports exactly the shared module\'s values, by identity', () => {
    // Named exports only, in case either side is loaded through CJS interop.
    const named = (module: object) => Object.keys(module).filter((name) => name !== 'default' && name !== '__esModule').sort();
    expect(named(retainedTools)).toEqual(named(wire));
    for (const name of named(wire)) {
      expect(retainedTools[name as keyof typeof retainedTools], name).toBe(wire[name as keyof typeof wire]);
    }
  });

  it('both env-approval-tools re-export the shared module and declare no schema of their own', () => {
    for (const file of ['apps/web/src/lib/ai/tools/env-approval-tools.ts', 'apps/web/src/imago/retained/lib/ai/tools/env-approval-tools.ts']) {
      const source = read(file);
      expect(source, file).toMatch(/from '@pagespace\/lib\/env-bridge\/approval-wire'/);
      expect(source, file).not.toMatch(/from 'zod'/);
      expect(source, file).not.toMatch(/\bz\./);
    }
  });

  it('the retained module is a pure re-export: it declares nothing', () => {
    const source = read('apps/web/src/imago/retained/lib/ai/tools/env-approval-tools.ts');
    expect(source).not.toMatch(/^\s*(export\s+)?(declare\s+)?(const|let|var|function|class|type|interface|enum)\s+[A-Za-z_$][\w$]*\s*[=<({:]/m);
  });
});
