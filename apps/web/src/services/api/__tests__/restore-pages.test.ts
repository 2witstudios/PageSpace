import { describe, it, expect, vi, beforeEach } from 'vitest';
import { planPageRestoreOps } from '../restore-pages-service';
import type { RestoreDiff } from '../restore-diff-service';
import type { BackupPageRow } from '../restore-diff-service';

// Its effect on the rows is proven against Postgres in lib/tasks/__tests__/trashed-page-triggers.integration.test.ts
vi.mock('@pagespace/lib/services/trashed-task-triggers', () => ({ disableTriggersOfTrashedTasks: vi.fn(async () => undefined) }));
vi.mock('@pagespace/lib/services/page-content-store', () => ({
  readPageContent: vi.fn(),
}));
vi.mock('@pagespace/lib/services/page-version-service', () => ({
  createPageVersion: vi.fn(),
  computePageStateHash: vi.fn().mockReturnValue('hash-xyz'),
}));
vi.mock('@pagespace/lib/sheets/store', () => ({
  replaceFromDocument: vi.fn(),
}));

import { readPageContent } from '@pagespace/lib/services/page-content-store';
import { createPageVersion } from '@pagespace/lib/services/page-version-service';
import { applyPageRestoreOps } from '../restore-pages-service';
import { replaceFromDocument } from '@pagespace/lib/sheets/store';

// ============================================================================
// planPageRestoreOps — pure function tests (zero mocks, zero I/O)
// ============================================================================

const makeDiff = (overrides: Partial<RestoreDiff> = {}): RestoreDiff => ({
  toCreate: [],
  toOverwrite: [],
  toOrphan: [],
  unchanged: [],
  ...overrides,
});

const makeRow = (pageId: string, contentRef: string | null = 'ref-1', isTrashed = false): BackupPageRow => ({
  pageId,
  title: 'Test Page',
  type: 'document',
  parentId: null,
  position: 0,
  isTrashed,
  trashedAt: isTrashed ? new Date('2024-01-01') : null,
  isPrivate: false,
  pageVersionId: contentRef ? 'pv-1' : null,
  contentRef,
  stateHash: 'hash-1',
});

describe('planPageRestoreOps', () => {
  it('toCreate → op create with correct fields including isTrashed', () => {
    const diff = makeDiff({ toCreate: [{ pageId: 'p1', title: 'Page 1', type: 'document' }] });
    const map = new Map([['p1', makeRow('p1', 'ref-1')]]);
    const ops = planPageRestoreOps(diff, map);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      op: 'create',
      pageId: 'p1',
      title: 'Test Page',
      type: 'document',
      contentRef: 'ref-1',
      isTrashed: false,
      trashedAt: null,
      isPrivate: false,
    });
  });

  it('toCreate with trashed backup row → propagates isTrashed: true and trashedAt', () => {
    const diff = makeDiff({ toCreate: [{ pageId: 'p1', title: 'Page 1', type: 'document' }] });
    const map = new Map([['p1', makeRow('p1', 'ref-1', true)]]);
    const ops = planPageRestoreOps(diff, map);
    expect(ops[0]).toMatchObject({ op: 'create', isTrashed: true });
    expect((ops[0] as { trashedAt: Date | null }).trashedAt).not.toBeNull();
  });

  it('toOverwrite → op overwrite', () => {
    const diff = makeDiff({ toOverwrite: [{ pageId: 'p2', title: 'P2', type: 'document', currentHash: 'c', backupHash: 'b' }] });
    const map = new Map([['p2', makeRow('p2')]]);
    const ops = planPageRestoreOps(diff, map);
    expect(ops).toHaveLength(1);
    expect(ops[0].op).toBe('overwrite');
    expect(ops[0].pageId).toBe('p2');
  });

  it('toOrphan → op soft-delete with only pageId', () => {
    const diff = makeDiff({ toOrphan: [{ pageId: 'p3', title: 'P3' }] });
    const ops = planPageRestoreOps(diff, new Map());
    expect(ops).toHaveLength(1);
    expect(ops[0]).toEqual({ op: 'soft-delete', pageId: 'p3' });
  });

  it('unchanged → not in output', () => {
    const diff = makeDiff({ unchanged: [{ pageId: 'p4' }] });
    const ops = planPageRestoreOps(diff, new Map());
    expect(ops).toHaveLength(0);
  });

  it('empty diff → []', () => {
    expect(planPageRestoreOps(makeDiff(), new Map())).toHaveLength(0);
  });

  it('pageId in toCreate missing from backupPageMap → throws', () => {
    const diff = makeDiff({ toCreate: [{ pageId: 'missing', title: 'X', type: 'document' }] });
    expect(() => planPageRestoreOps(diff, new Map())).toThrow();
  });

  it('output length equals toCreate + toOverwrite + toOrphan', () => {
    const diff = makeDiff({
      toCreate: [{ pageId: 'a', title: 'A', type: 'document' }],
      toOverwrite: [{ pageId: 'b', title: 'B', type: 'document', currentHash: null, backupHash: null }],
      toOrphan: [{ pageId: 'c', title: 'C' }],
      unchanged: [{ pageId: 'd' }],
    });
    const map = new Map([['a', makeRow('a')], ['b', makeRow('b')]]);
    const ops = planPageRestoreOps(diff, map);
    expect(ops).toHaveLength(3);
  });

  it('calling twice with same args returns identical output (pure)', () => {
    const diff = makeDiff({
      toCreate: [{ pageId: 'x', title: 'X', type: 'document' }],
      toOrphan: [{ pageId: 'y', title: 'Y' }],
    });
    const map = new Map([['x', makeRow('x')]]);
    expect(planPageRestoreOps(diff, map)).toEqual(planPageRestoreOps(diff, map));
  });
});

// ============================================================================
// applyPageRestoreOps — effectful executor tests (mock tx, readPageContent, createPageVersion)
// ============================================================================

const makeTx = () => ({
  insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue([]) }),
  update: vi.fn().mockReturnValue({
    set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
  }),
  delete: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
});

describe('applyPageRestoreOps — sheets restore into rows', () => {
  const makeOp = (
    op: 'create' | 'overwrite',
    pageId: string,
    type: string,
    contentRef: string | null = 'ref-1',
  ) => ({
    op, pageId, title: 'T', type, parentId: null, position: 0,
    contentRef, isTrashed: false, trashedAt: null, isPrivate: false,
  });

  const driveId = 'drive_1';
  const userId = 'user_1';
  const backupId = 'backup_1';
  const changeGroupId = 'cg_1';
  const changeGroupType = 'user' as const;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createPageVersion).mockResolvedValue({
      id: 'pv-new', contentRef: 'ref-new', contentSize: 1, compressed: false,
      storedSize: 1, compressionRatio: 1,
    } as never);
  });

  it('writes a restored sheet into its rows, not just the content column', async () => {
    // `pages.content` is empty for a materialised sheet and no sheet read path
    // consults it, so writing the document there restored nothing a user could
    // see while reporting success.
    vi.mocked(readPageContent).mockResolvedValue('#%PAGESPACE_SHEETDOC v1\npage_id = "p1"\n');
    const ops = [makeOp('overwrite', 'p1', 'SHEET')];
    const tx = makeTx();

    await applyPageRestoreOps(ops, driveId, userId, backupId, changeGroupId, changeGroupType, tx as never);

    expect(replaceFromDocument).toHaveBeenCalledTimes(1);
    const [ref, content] = vi.mocked(replaceFromDocument).mock.calls[0];
    expect(ref).toEqual({ pageId: 'p1' });
    expect(content).toContain('PAGESPACE_SHEETDOC');
  });

  it('clears existing rows when the restored sheet was empty at backup time', async () => {
    // Otherwise the restore reports success while the spreadsheet keeps its
    // current, post-backup data — the one page type where restore silently
    // restores nothing.
    vi.mocked(readPageContent).mockResolvedValue('');
    const ops = [makeOp('overwrite', 'p1', 'SHEET')];
    const tx = makeTx();

    await applyPageRestoreOps(ops, driveId, userId, backupId, changeGroupId, changeGroupType, tx as never);

    expect(replaceFromDocument).not.toHaveBeenCalled();
    expect(tx.delete).toHaveBeenCalled();
  });

  it('aborts the whole restore when the stored content cannot be read', async () => {
    // A read failure is UNKNOWN content, not empty content. Tolerating it wrote
    // the empty string into `pages.content` for every page type and cleared the
    // rows of every sheet — one transient blob hiccup silently emptying real
    // data under the banner of a successful restore. A restore is deliberate
    // and retryable, so it fails loudly instead.
    vi.mocked(readPageContent).mockRejectedValue(new Error('S3 error'));
    const ops = [makeOp('overwrite', 'p1', 'SHEET')];
    const tx = makeTx();

    await expect(
      applyPageRestoreOps(ops, driveId, userId, backupId, changeGroupId, changeGroupType, tx as never),
    ).rejects.toThrow('S3 error');

    expect(replaceFromDocument).not.toHaveBeenCalled();
    expect(tx.delete).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('leaves sheet rows alone when the backup has no content ref', async () => {
    // A pruned page version and a genuinely empty page are indistinguishable
    // here, so the content is unknown — clearing the rows on that evidence
    // would destroy a live spreadsheet to "restore" data we never read.
    const ops = [makeOp('overwrite', 'p1', 'SHEET', null)];
    const tx = makeTx();

    await applyPageRestoreOps(ops, driveId, userId, backupId, changeGroupId, changeGroupType, tx as never);

    expect(readPageContent).not.toHaveBeenCalled();
    expect(replaceFromDocument).not.toHaveBeenCalled();
    expect(tx.delete).not.toHaveBeenCalled();
  });

  it('leaves non-sheet pages on the document path', async () => {
    vi.mocked(readPageContent).mockResolvedValue('<p>hello</p>');
    const ops = [makeOp('overwrite', 'p1', 'DOCUMENT')];
    const tx = makeTx();

    await applyPageRestoreOps(ops, driveId, userId, backupId, changeGroupId, changeGroupType, tx as never);

    expect(replaceFromDocument).not.toHaveBeenCalled();
    expect(tx.delete).not.toHaveBeenCalled();
  });
});

describe('applyPageRestoreOps', () => {
  const driveId = 'drive_1';
  const userId = 'user_1';
  const backupId = 'backup_1';
  const changeGroupId = 'cg_1';
  const changeGroupType = 'user' as const;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createPageVersion).mockResolvedValue({
      id: 'pv-new',
      contentRef: 'ref-new',
      contentSize: 100,
      compressed: false,
      storedSize: 100,
      compressionRatio: 1,
    });
  });

  const makeOp = (overrides: Partial<Parameters<typeof planPageRestoreOps>[0]['toCreate'][0]> & { op: 'create' | 'overwrite'; pageId: string; isTrashed?: boolean; trashedAt?: Date | null; contentRef?: string | null } = { op: 'create', pageId: 'p1' }) => ({
    op: overrides.op,
    pageId: overrides.pageId,
    title: 'T',
    type: 'document',
    parentId: null,
    position: 0,
    contentRef: overrides.contentRef !== undefined ? overrides.contentRef : 'ref-1',
    isTrashed: overrides.isTrashed ?? false,
    trashedAt: overrides.trashedAt ?? null,
    isPrivate: false,
  });

  it('create with non-null contentRef → readPageContent called, createPageVersion called with source restore', async () => {
    vi.mocked(readPageContent).mockResolvedValue('page content');
    const ops = [makeOp({ op: 'create', pageId: 'p1', contentRef: 'ref-1' })];
    const tx = makeTx();

    await applyPageRestoreOps(ops, driveId, userId, backupId, changeGroupId, changeGroupType, tx as never);

    expect(readPageContent).toHaveBeenCalledWith('ref-1');
    expect(createPageVersion).toHaveBeenCalledWith(
      expect.objectContaining({ pageId: 'p1', source: 'restore' }),
      expect.objectContaining({ tx }),
    );
  });

  it('create with null contentRef → readPageContent not called, createPageVersion called with empty content', async () => {
    const ops = [makeOp({ op: 'create', pageId: 'p2', contentRef: null })];
    const tx = makeTx();

    await applyPageRestoreOps(ops, driveId, userId, backupId, changeGroupId, changeGroupType, tx as never);

    expect(readPageContent).not.toHaveBeenCalled();
    expect(createPageVersion).toHaveBeenCalledWith(
      expect.objectContaining({ pageId: 'p2', content: '' }),
      expect.anything(),
    );
  });

  it('overwrite → tx.update called with stateHash, createPageVersion called', async () => {
    vi.mocked(readPageContent).mockResolvedValue('content');
    const ops = [makeOp({ op: 'overwrite', pageId: 'p3', contentRef: 'ref-3' })];
    const tx = makeTx();

    await applyPageRestoreOps(ops, driveId, userId, backupId, changeGroupId, changeGroupType, tx as never);

    expect(tx.update).toHaveBeenCalled();
    const setArgs = tx.update.mock.results[0].value.set.mock.calls[0][0] as Record<string, unknown>;
    expect(setArgs).toHaveProperty('stateHash');
    expect(setArgs).toHaveProperty('contentRevision');
    expect(createPageVersion).toHaveBeenCalledWith(
      expect.objectContaining({ pageId: 'p3', source: 'restore' }),
      expect.anything(),
    );
  });

  it('create → tx.insert called with stateHash from computePageStateHash', async () => {
    vi.mocked(readPageContent).mockResolvedValue('content');
    const ops = [makeOp({ op: 'create', pageId: 'p1' })];
    const tx = makeTx();

    await applyPageRestoreOps(ops, driveId, userId, backupId, changeGroupId, changeGroupType, tx as never);

    const insertArgs = tx.insert.mock.results[0].value.values.mock.calls[0][0] as Record<string, unknown>;
    expect(insertArgs).toHaveProperty('stateHash', 'hash-xyz');
  });

  it('create with isTrashed: true → insert propagates isTrashed and trashedAt', async () => {
    vi.mocked(readPageContent).mockResolvedValue('');
    const trashedAt = new Date('2024-03-01');
    const ops = [makeOp({ op: 'create', pageId: 'p1', contentRef: null, isTrashed: true, trashedAt })];
    const tx = makeTx();

    await applyPageRestoreOps(ops, driveId, userId, backupId, changeGroupId, changeGroupType, tx as never);

    const insertArgs = tx.insert.mock.results[0].value.values.mock.calls[0][0] as Record<string, unknown>;
    expect(insertArgs.isTrashed).toBe(true);
    expect(insertArgs.trashedAt).toBe(trashedAt);
  });

  it('soft-delete → tx.update sets isTrashed true, readPageContent and createPageVersion not called', async () => {
    const ops = [{ op: 'soft-delete' as const, pageId: 'p4' }];
    const tx = makeTx();

    await applyPageRestoreOps(ops, driveId, userId, backupId, changeGroupId, changeGroupType, tx as never);

    expect(tx.update).toHaveBeenCalled();
    expect(readPageContent).not.toHaveBeenCalled();
    expect(createPageVersion).not.toHaveBeenCalled();
  });

  it('readPageContent rejects during prefetch → the restore aborts, nothing is written', async () => {
    // Previously tolerated: the failure cached `''` and the page was restored
    // WITH EMPTY CONTENT, which is data loss dressed as success. Nothing has
    // been written at the point the prefetch runs, so throwing leaves the
    // backup fully re-runnable.
    vi.mocked(readPageContent).mockRejectedValue(new Error('S3 error'));
    const ops = [makeOp({ op: 'create', pageId: 'p5', contentRef: 'ref-5' })];
    const tx = makeTx();

    await expect(
      applyPageRestoreOps(ops, driveId, userId, backupId, changeGroupId, changeGroupType, tx as never),
    ).rejects.toThrow('S3 error');

    expect(createPageVersion).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });
});
