/**
 * LEN-40: the approval card exists twice, classic's (`apps/web/src`) and this
 * retained copy, and the type checker cannot tell when a change lands in only
 * one. The copy is deliberate (IMG-20.1, `docs/imago/reuse-inventory.md`,
 * "Approval card parity"), so this guard is what keeps the two equal:
 *
 * - the card is classic's file, rewritten only as every copied file was (its three Next adapters, and
 *   `@/` → `@/imago/retained/` for each module that still has a copy);
 * - the wire contract is not copied at all: both `env-approval-tools.ts`
 *   re-export `@pagespace/lib/env-bridge/approval-wire`, and this checks the
 *   retained one hands out exactly those objects and declares none of its own.
 *
 * A failure here means: make the same change in the other copy (or, for a
 * schema, in `approval-wire.ts`), not loosen this test.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as wire from '@pagespace/lib/env-bridge/approval-wire';
import * as retainedTools from '@/imago/retained/lib/ai/tools/env-approval-tools';

const repoRoot = path.resolve(__dirname, '../../../../../../../../../..');
const read = (relative: string) => readFileSync(path.join(repoRoot, relative), 'utf8');

/**
 * What copying a classic file into retained/ changed: a module that still has a retained copy is
 * imported from there (the others are folded into their originals, IMX-3), and the three Next modules
 * a retained surface may not import directly go through its adapters.
 */
const hasCopy = (module: string): boolean =>
  ['.ts', '.tsx', '/index.ts', '/index.tsx'].some((end) => existsSync(path.join(repoRoot, `apps/web/src/imago/retained/${module}${end}`)));
const PORT_ADAPTERS: ReadonlyArray<readonly [string, string]> = [
  ['next/navigation', '@/imago/retained-adapters/navigation'],
  ['next/link', '@/imago/retained-adapters/link'],
  ['next-themes', '@/imago/retained-adapters/theme'],
];
const asRetained = (classic: string) =>
  PORT_ADAPTERS.reduce(
    (content, [from, to]) => content.replaceAll(`from '${from}'`, `from '${to}'`).replaceAll(`from "${from}"`, `from "${to}"`),
    classic.replace(/@\/([\w./-]+)/g, (own, module: string) => (hasCopy(module) ? `@/imago/retained/${module}` : own)),
  );

describe('the retained approval card', () => {
  it('is classic\'s card, rewritten only as every copied file was', () => {
    const classic = read('apps/web/src/components/ai/shared/chat/env-approval/EnvApprovalCard.tsx');
    const retained = read('apps/web/src/imago/retained/components/ai/shared/chat/env-approval/EnvApprovalCard.tsx');
    expect(retained).toBe(asRetained(classic));
  });
});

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
