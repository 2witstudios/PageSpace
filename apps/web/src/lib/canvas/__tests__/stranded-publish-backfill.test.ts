/**
 * runStrandedPublishBackfill — the #3127 backfill that takes down publishes
 * left on a drive their page has since moved out of.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  runStrandedPublishBackfill,
  type StrandedPublish,
  type StrandedPublishBackfillDeps,
} from '../stranded-publish-backfill';

const row = (pageId: string, publishedDriveId: string, currentDriveId = 'drive-new'): StrandedPublish => ({
  pageId,
  publishedDriveId,
  currentDriveId,
});

function makeDeps(rows: StrandedPublish[], overrides: Partial<StrandedPublishBackfillDeps> = {}) {
  const byId = new Map(rows.map((r) => [r.pageId, r]));
  const lines: string[] = [];
  const defaults = {
    findStranded: vi.fn(async () => rows),
    recheck: vi.fn(async (pageId: string) => byId.get(pageId) ?? null),
    unpublish: vi.fn(async (_pageId: string) => ({ unpublished: true })),
    regenerateSiteFiles: vi.fn(async (_driveId: string) => undefined),
    recordAudit: vi.fn(async () => undefined),
    log: vi.fn((line: string) => {
      lines.push(line);
    }),
  };
  const deps = { ...defaults, ...overrides } as typeof defaults;
  return { deps, lines };
}

describe('runStrandedPublishBackfill', () => {
  it('given --dry-run, should count rows per published drive and change nothing', async () => {
    const { deps, lines } = makeDeps([row('p1', 'drive-a'), row('p2', 'drive-a'), row('p3', 'drive-b')]);

    const summary = await runStrandedPublishBackfill({ dryRun: true }, deps);

    expect(summary).toEqual({
      found: 3,
      byDrive: { 'drive-a': 2, 'drive-b': 1 },
      unpublished: 0,
      skipped: 0,
      failed: 0,
      auditFailed: 0,
    });
    expect(deps.unpublish).not.toHaveBeenCalled();
    expect(deps.recordAudit).not.toHaveBeenCalled();
    expect(deps.regenerateSiteFiles).not.toHaveBeenCalled();
    expect(lines[0]).toBe('[DRY RUN] 3 stranded publish(es) across 2 drive(s)');
  });

  it('given stranded rows, should unpublish each, audit it with the stale reason fields, and rebuild each old drive once', async () => {
    const { deps } = makeDeps([row('p1', 'drive-a', 'drive-x'), row('p2', 'drive-a'), row('p3', 'drive-b')]);

    const summary = await runStrandedPublishBackfill({ dryRun: false }, deps);

    expect(deps.unpublish.mock.calls.map(([id]) => id)).toEqual(['p1', 'p2', 'p3']);
    expect(deps.recordAudit).toHaveBeenCalledWith({ pageId: 'p1', previousDriveId: 'drive-a', currentDriveId: 'drive-x' });
    expect(deps.recordAudit).toHaveBeenCalledTimes(3);
    expect(deps.regenerateSiteFiles.mock.calls.map(([id]) => id).sort()).toEqual(['drive-a', 'drive-b']);
    expect(summary).toMatchObject({ unpublished: 3, skipped: 0, failed: 0, auditFailed: 0 });
  });

  it('given a page moved back into its published drive since the scan, should leave its publish alone', async () => {
    const { deps } = makeDeps([row('p1', 'drive-a'), row('p2', 'drive-b')], {
      recheck: vi.fn(async (pageId: string) => (pageId === 'p1' ? null : row('p2', 'drive-b'))),
    });

    const summary = await runStrandedPublishBackfill({ dryRun: false }, deps);

    expect(deps.unpublish.mock.calls.map(([id]) => id)).toEqual(['p2']);
    expect(deps.regenerateSiteFiles.mock.calls.map(([id]) => id)).toEqual(['drive-b']);
    expect(summary).toMatchObject({ unpublished: 1, skipped: 1, failed: 0 });
  });

  it('given a page already unpublished by the time its turn comes, should skip it without auditing', async () => {
    const { deps } = makeDeps([row('p1', 'drive-a')], {
      unpublish: vi.fn(async () => ({ unpublished: false })),
    });

    const summary = await runStrandedPublishBackfill({ dryRun: false }, deps);

    expect(deps.recordAudit).not.toHaveBeenCalled();
    expect(deps.regenerateSiteFiles).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ unpublished: 0, skipped: 1 });
  });

  it('given an unpublish that throws, should count it, keep going, and not log the error message', async () => {
    const { deps, lines } = makeDeps([row('p1', 'drive-a'), row('p2', 'drive-b')], {
      unpublish: vi.fn(async (pageId: string) => {
        if (pageId === 'p1') throw new Error('secret row content');
        return { unpublished: true };
      }),
    });

    const summary = await runStrandedPublishBackfill({ dryRun: false }, deps);

    expect(summary).toMatchObject({ unpublished: 1, failed: 1 });
    expect(deps.recordAudit).toHaveBeenCalledTimes(1);
    expect(deps.regenerateSiteFiles.mock.calls.map(([id]) => id)).toEqual(['drive-b']);
    expect(lines.join('\n')).not.toContain('secret row content');
  });

  it('given an audit write that fails, should still count the page unpublished and report the audit failure', async () => {
    const { deps } = makeDeps([row('p1', 'drive-a')], {
      recordAudit: vi.fn(async () => {
        throw new Error('audit down');
      }),
    });

    const summary = await runStrandedPublishBackfill({ dryRun: false }, deps);

    expect(summary).toMatchObject({ unpublished: 1, failed: 0, auditFailed: 1 });
    expect(deps.regenerateSiteFiles).toHaveBeenCalledWith('drive-a');
  });

  it('given --limit, should handle only the first N rows', async () => {
    const { deps } = makeDeps([row('p1', 'drive-a'), row('p2', 'drive-a'), row('p3', 'drive-b')]);

    const summary = await runStrandedPublishBackfill({ dryRun: false, limit: 2 }, deps);

    expect(summary.found).toBe(2);
    expect(summary.byDrive).toEqual({ 'drive-a': 2 });
    expect(deps.unpublish.mock.calls.map(([id]) => id)).toEqual(['p1', 'p2']);
  });

  it('given nothing stranded, should do nothing', async () => {
    const { deps } = makeDeps([]);

    const summary = await runStrandedPublishBackfill({ dryRun: false }, deps);

    expect(summary).toMatchObject({ found: 0, unpublished: 0 });
    expect(deps.unpublish).not.toHaveBeenCalled();
  });
});
