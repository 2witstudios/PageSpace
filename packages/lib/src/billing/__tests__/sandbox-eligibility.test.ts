import { DEPLOYMENT_CAPABILITY_TIER } from '../deployment-capability';
import { readFileSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  SANDBOX_ELIGIBLE_TIERS,
  isSandboxAvailable,
  isSandboxTierEligible,
  resolveEffectiveSandboxTier,
  resolveEffectiveSandboxTierForMode,
  resolveSandboxPayerTier,
  sandboxTierIneligibleMessage,
  computeTierForDrive,
} from '../sandbox-eligibility';
import { TIERS, type SubscriptionTier } from '../subscription-tiers';
import type { DeploymentMode } from '../../deployment-mode';

const ALL_TIERS: readonly SubscriptionTier[] = TIERS;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('isSandboxTierEligible — the pure price-list predicate', () => {
  it('is the tier table, and nothing else', () => {
    for (const tier of ALL_TIERS) {
      expect(isSandboxTierEligible(tier)).toBe(SANDBOX_ELIGIBLE_TIERS.includes(tier));
    }
    expect(isSandboxTierEligible('free')).toBe(false);
  });

  it('does not move with deployment mode — a price list describes the plan, not the process', () => {
    vi.stubEnv('DEPLOYMENT_MODE', 'tenant');
    expect(isSandboxTierEligible('free')).toBe(false);
  });
});

describe('resolveEffectiveSandboxTierForMode — the single seam', () => {
  it('leaves the stored tier alone on cloud', () => {
    for (const tier of ALL_TIERS) {
      expect(resolveEffectiveSandboxTierForMode(tier, 'cloud')).toBe(tier);
    }
  });

  it('given onprem personal tiers, should retain deployment compute capability', () => {
    for (const tier of ALL_TIERS) {
      expect(resolveEffectiveSandboxTierForMode(tier, 'onprem')).toBe('business');
    }
    expect(isSandboxTierEligible(resolveEffectiveSandboxTierForMode('free', 'onprem'))).toBe(true);
  });

  it('normalizes every stored tier to the tenant effective tier on tenant', () => {
    for (const tier of ALL_TIERS) {
      expect(resolveEffectiveSandboxTierForMode(tier, 'tenant')).toBe(DEPLOYMENT_CAPABILITY_TIER);
    }
  });

  it('is idempotent, so a gate may normalize defensively without changing the answer', () => {
    for (const mode of ['cloud', 'tenant', 'onprem'] as DeploymentMode[]) {
      for (const tier of ALL_TIERS) {
        const once = resolveEffectiveSandboxTierForMode(tier, mode);
        expect(resolveEffectiveSandboxTierForMode(once, mode)).toBe(once);
      }
    }
  });

  it('resolves to an ELIGIBLE tier on tenant — a bypass that lands on an ineligible tier is no bypass', () => {
    expect(isSandboxTierEligible(DEPLOYMENT_CAPABILITY_TIER)).toBe(true);
  });

  it('keeps a real ceiling on tenant rather than an unlimited sentinel', () => {
    expect(ALL_TIERS).toContain(DEPLOYMENT_CAPABILITY_TIER);
  });
});

describe('resolveEffectiveSandboxTier — the env-reading edge', () => {
  it('reads DEPLOYMENT_MODE, and treats anything unrecognized as cloud', () => {
    vi.stubEnv('DEPLOYMENT_MODE', 'tenant');
    expect(resolveEffectiveSandboxTier('free')).toBe(DEPLOYMENT_CAPABILITY_TIER);

    vi.stubEnv('DEPLOYMENT_MODE', 'onprem');
    expect(resolveEffectiveSandboxTier('free')).toBe('business');

    vi.stubEnv('DEPLOYMENT_MODE', '');
    expect(resolveEffectiveSandboxTier('free')).toBe('free');

    vi.stubEnv('DEPLOYMENT_MODE', 'Tenant');
    expect(resolveEffectiveSandboxTier('free')).toBe('free');
  });
});

describe('isSandboxAvailable — the gate', () => {
  it('is unchanged on cloud: paid tiers only', () => {
    vi.stubEnv('DEPLOYMENT_MODE', 'cloud');
    expect(isSandboxAvailable('free')).toBe(false);
    expect(isSandboxAvailable('pro')).toBe(true);
    expect(isSandboxAvailable('business')).toBe(true);
  });

  it('is unchanged with DEPLOYMENT_MODE unset (the cloud default)', () => {
    vi.stubEnv('DEPLOYMENT_MODE', undefined);
    expect(isSandboxAvailable('free')).toBe(false);
    expect(isSandboxAvailable('pro')).toBe(true);
  });

  it('grants every tier on tenant — including the seeded default `free`', () => {
    vi.stubEnv('DEPLOYMENT_MODE', 'tenant');
    for (const tier of ALL_TIERS) {
      expect(isSandboxAvailable(tier)).toBe(true);
    }
  });

  it('given onprem personal Free, should allow deployment compute', () => {
    vi.stubEnv('DEPLOYMENT_MODE', 'onprem');
    expect(isSandboxAvailable('free')).toBe(true);
    expect(isSandboxAvailable('pro')).toBe(true);
  });
});

describe('FREE_HOME_COMPUTE_ENABLED, the operator switch for Free Home', () => {
  const freeHome = () => isSandboxAvailable('free', { homeEnv: true });

  it.each(['true', 'TRUE', ' true '])('given %j, should turn Free Home on', (value) => {
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', value);
    expect(freeHome()).toBe(true);
  });

  it.each([undefined, '', ' ', 'false', '0', '1', 'on', 'ture'])('given %j, should refuse Free Home', (value) => {
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', value);
    expect(freeHome()).toBe(false);
  });

  it('given the switch off, should not touch paid plans or billing-disabled installations', () => {
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', 'false');
    expect(isSandboxAvailable('pro')).toBe(true);
    expect(isSandboxAvailable('business', { homeEnv: true })).toBe(true);
    vi.stubEnv('DEPLOYMENT_MODE', 'tenant');
    expect(freeHome()).toBe(true);
  });

  it('should name Home in a refusal only while the switch is on, following it without a restart', () => {
    expect(sandboxTierIneligibleMessage('Needs Pro.')).toBe('Needs Pro.');
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', 'true');
    expect(sandboxTierIneligibleMessage('Needs Pro.')).toContain('Home environment');
  });
});

describe('resolveSandboxPayerTier', () => {
  it("WAL-9 (partial) an org drive's session runs on the org's tier, never the lead's or the owner's own plan", async () => {
    const getUserSubscriptionTier = vi.fn(async (): Promise<SubscriptionTier> => 'free');
    const tier = await resolveSandboxPayerTier(
      { driveId: 'd-org', ownerId: 'free-member' },
      { lookupDriveBillingFacts: async () => ({ ownerId: 'free-lead', orgId: 'org-1' }), getUserSubscriptionTier },
    );
    expect(tier).toBe('business');
    expect(getUserSubscriptionTier).not.toHaveBeenCalled();
  });

  it("a personal drive's session runs on its owner's tier", async () => {
    const tier = await resolveSandboxPayerTier(
      { driveId: 'd1', ownerId: 'member' },
      { lookupDriveBillingFacts: async () => ({ ownerId: 'owner', orgId: null }), getUserSubscriptionTier: async (id) => (id === 'owner' ? 'pro' : 'free') },
    );
    expect(tier).toBe('pro');
  });
});

describe('resolveSandboxPayerTier — an unresolvable drive', () => {
  it("WAL-9 (partial) a drive session whose drive cannot be resolved confers no paid tier — the owner's own plan never stands in for the drive's", async () => {
    const getUserSubscriptionTier = vi.fn(async (): Promise<SubscriptionTier> => 'pro');
    const tier = await resolveSandboxPayerTier(
      { driveId: 'd-gone', ownerId: 'pro-owner' },
      { lookupDriveBillingFacts: async () => null, getUserSubscriptionTier },
    );
    expect(tier).toBe('free');
    expect(getUserSubscriptionTier).not.toHaveBeenCalled();
  });
});

describe('computeTierForDrive', () => {
  it("WAL-9 (partial) an org drive's compute follows the org's tier, not the lead's", () => {
    expect(computeTierForDrive({ orgId: 'org-1' }, 'free', false)).toBe('business');
  });

  it("a personal drive, or no drive, keeps the owner's tier", () => {
    expect(computeTierForDrive({ orgId: null }, 'pro', false)).toBe('pro');
    expect(computeTierForDrive(undefined, 'free', false)).toBe('free');
  });

  it("WAL-8 (partial) SEAT-9 (partial) a LAPSED org drive's compute has no Business entitlement: free, so no sandbox, whatever the lead's plan", () => {
    expect(computeTierForDrive({ orgId: 'org-1' }, 'pro', true)).toBe('free');
    expect(isSandboxAvailable(computeTierForDrive({ orgId: 'org-1' }, 'pro', true))).toBe(false);
    expect(computeTierForDrive({ orgId: null }, 'pro', true)).toBe('pro');
  });
});

/**
 * Sweep: the seam is only a seam while it is the ONLY place the question is
 * asked. These scan the repo's source rather than a module graph, because what
 * regresses is a future edit reaching for the raw tier table (or writing its own
 * `isTenantMode()` branch beside a tier read) — exactly what a unit test of the
 * current call sites cannot see.
 */
const REPO_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const SCAN_DIRS = [
  'packages/lib/src',
  'apps/web/src',
  'apps/realtime/src',
  'apps/marketing/src',
  'apps/processor/src',
];

/**
 * Comment lines dropped everywhere the sweep looks: these modules DOCUMENT the
 * rule at length, naming the very identifiers being swept for, and a sweep that
 * reads prose as code fails on its own explanation.
 *
 * Whole LINES, never partial ones (review): a regex that deletes from `//` to
 * end-of-line also fires inside a string literal, so `const s = 'a // b';
 * isTenantMode();` would lose the call and the sweep would pass on a real
 * violation. This drops a line only when the line IS a comment — nothing on a
 * line of code is ever removed — so a violation can hide only by living inside
 * something that lexically is a comment, which it cannot. It errs the safe way:
 * an identifier in a TRAILING comment still counts as a hit, i.e. a false
 * positive a maintainer must reword, not a false pass.
 */
function stripCommentLines(src: string): string {
  let inBlock = false;
  return src
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      if (inBlock) {
        const end = trimmed.indexOf('*/');
        if (end === -1) return false;
        inBlock = false;
        // A block can END mid-line; whatever follows `*/` is code, so keep it.
        // (A JSDoc continuation line starting with `*` is always inside a block,
        // which is why nothing needs to special-case that shape — and why a line
        // of arithmetic wrapped onto a leading `*` survives.)
        return trimmed.slice(end + 2).trim().length > 0;
      }
      if (trimmed.startsWith('/*')) {
        const end = trimmed.indexOf('*/');
        if (end === -1) {
          inBlock = true;
          return false;
        }
        return trimmed.slice(end + 2).trim().length > 0;
      }
      return !trimmed.startsWith('//');
    })
    .join('\n');
}

function sourceFiles(): { path: string; src: string }[] {
  const out: { path: string; src: string }[] = [];
  const walk = (dir: string, rel: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // a scanned app may not exist in a partial checkout
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.next') continue;
      const child = `${dir}/${entry.name}`;
      const childRel = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(child, childRel);
      } else if (/\.tsx?$/.test(entry.name)) {
        out.push({ path: childRel.slice(1), src: stripCommentLines(readFileSync(child, 'utf8')) });
      }
    }
  };
  for (const dir of SCAN_DIRS) walk(`${REPO_ROOT}${dir}`, `/${dir}`);
  return out;
}

/** Two separate questions, deliberately not one alternation: mixing an anchored
 *  branch with an unanchored one reads as a precedence bug (and CodeQL flags it). */
function isTestPath(path: string): boolean {
  return path.includes('/__tests__/') || /\.test\.tsx?$/.test(path);
}

function nonTestFiles() {
  return sourceFiles().filter(({ path }) => !isTestPath(path));
}

describe('the sweep\'s comment stripper', () => {
  it('drops comment lines, block and line alike', () => {
    const src = ['// isTenantMode();', '/* isTenantMode();', '   isTenantMode(); */', 'const a = 1;'].join('\n');
    expect(stripCommentLines(src)).toBe('const a = 1;');
  });

  it('never truncates a line of code — a `//` inside a literal must not hide what follows', () => {
    const src = "const s = 'a // b'; isTenantMode();";
    expect(stripCommentLines(src)).toContain('isTenantMode()');
  });

  it('keeps code that precedes a trailing comment', () => {
    expect(stripCommentLines('isTenantMode(); // why')).toContain('isTenantMode()');
  });

  it('keeps code that FOLLOWS a block comment, on one line or after it closes', () => {
    expect(stripCommentLines('/* rationale */ isTenantMode();')).toContain('isTenantMode()');
    expect(stripCommentLines(['/* rationale', '   more */ isTenantMode();'].join('\n'))).toContain(
      'isTenantMode()',
    );
  });

  it('keeps a continuation line that merely starts with `*` — that is arithmetic, not a comment', () => {
    expect(stripCommentLines(['const n = 2', '  * isTenantMode();'].join('\n'))).toContain(
      'isTenantMode()',
    );
  });
});

describe('eligibility sweep — one place decides', () => {
  it('finds source to scan at all (a silently empty sweep proves nothing)', () => {
    expect(nonTestFiles().length).toBeGreaterThan(500);
  });

  it('no gate reads the raw tier table: SANDBOX_ELIGIBLE_TIERS is referenced only where it is defined', () => {
    const offenders = nonTestFiles()
      .filter(({ src }) => src.includes('SANDBOX_ELIGIBLE_TIERS'))
      .map(({ path }) => path);
    expect(offenders).toEqual(['packages/lib/src/billing/sandbox-eligibility.ts']);
  });

  it('the pure predicate is used only by the price list, never by a gate', () => {
    const offenders = nonTestFiles()
      .filter(({ src }) => src.includes('isSandboxTierEligible'))
      .map(({ path }) => path)
      .sort();
    expect(offenders).toEqual([
      'apps/marketing/src/app/pricing/page.tsx',
      'packages/lib/src/billing/sandbox-eligibility.ts',
    ]);
  });

  it('no sandbox/env/quota module branches on deployment mode beside a tier read', () => {
    const offenders = nonTestFiles()
      .filter(({ path }) => /\/(sandbox|drive-envs|agent-workspaces)\//.test(path))
      .filter(({ src }) => /\bisTenantMode\s*\(|\bisCloud\s*\(|\bgetDeploymentMode\s*\(/.test(src))
      .map(({ path }) => path);
    expect(offenders).toEqual([]);
  });

  it('the tier-indexed ceiling tables are only ever indexed by the EFFECTIVE tier', () => {
    const quota = stripCommentLines(
      readFileSync(`${REPO_ROOT}packages/lib/src/services/sandbox/quota.ts`, 'utf8'),
    );
    for (const table of ['CONCURRENCY_LIMITS', 'DRIVE_ENV_LIMITS']) {
      const lookups = [...quota.matchAll(new RegExp(`${table}\\[([^\\]]*)\\]`, 'g'))].map((m) => m[1]);
      expect(lookups.length).toBeGreaterThan(0);
      expect(lookups).toEqual(lookups.map(() => 'resolveEffectiveSandboxTier(tier)'));
    }
  });
});
