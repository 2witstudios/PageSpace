/**
 * Unit tests for movePagesToDrive — the shared cross-drive move implementation
 * behind POST /api/pages/bulk-move and the AI `move_page` tool.
 *
 * Focus areas the route-level contract test cannot reach directly:
 * - the authorizer contract (which question is asked, about WHICH drive, in what
 *   order, and where it short-circuits)
 * - the descendant cascade (batching, cycle termination, depth ceiling)
 * - the home-page invariant, positions and activity attribution
 * - unpublishing pages that leave the drive they were published under
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

// ── Mocks (before imports) ──────────────────────────────────────────────

// Covered against a real database in app/api/pages/__tests__/imago-page.integration.test.ts.
vi.mock('@pagespace/lib/agents/imago-page-care', () => ({ IMAGO_PAGE_MOVE_ERROR: 'imago', wouldTakeImagoOutOfHome: vi.fn(async () => false) }));
// Covered against a real database in app/api/pages/__tests__/move-agents.integration.test.ts.
vi.mock('@pagespace/lib/agents/agent-workflows', () => ({ switchOffWorkflowsLeftBy: vi.fn(async () => []) }));
vi.mock('@pagespace/lib/agents/agent-drive-reach', () => ({
  lockAgentsAmong: vi.fn(async () => []),
  moveAgentReach: vi.fn(async () => ({ memberships: [], grants: [] })),
  agentsCanBeAddedTo: vi.fn(async () => true),
}));
// Real refusal string kept, so a reworded constant cannot pass silently.
vi.mock('@pagespace/lib/memory/memory-pages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pagespace/lib/memory/memory-pages')>();
  return { ...actual, findProtectedMemoryPages: vi.fn().mockResolvedValue(new Set<string>()) };
});

vi.mock('@pagespace/lib/pages/circular-reference-guard', () => ({
  validatePageMove: vi.fn().mockResolvedValue({ valid: true }),
}));

vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({
  getActorInfo: vi.fn().mockResolvedValue({
    actorEmail: 'test@example.com',
    actorDisplayName: 'Test User',
  }),
  logPageActivity: vi.fn(),
}));

vi.mock('@pagespace/lib/monitoring/change-group', () => ({
  createChangeGroupId: vi.fn(() => 'change-group-123'),
}));

vi.mock('@/services/api/task-sync-service', () => ({
  syncTaskItemOnMove: vi.fn().mockResolvedValue(undefined),
  scrubDriveScopedTaskAssociations: vi.fn().mockResolvedValue(undefined),
}));

// [D-OW-33] the lapse guard: no org (null) unless a test lapses the source drive.
const checkDriveMayLoosen = vi.hoisted(() => vi.fn(async (_tx?: unknown, _driveId?: unknown, _loosens?: unknown): Promise<unknown> => null));
vi.mock('@pagespace/lib/permissions/org-lapse-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/permissions/org-lapse-guard')>()),
  checkDriveMayLoosen,
}));
type UnpublishResult = { unpublished: false } | { unpublished: true; driveId: string; path: string };
const unpublishPage = vi.hoisted(() =>
  vi.fn(async (_pageId: string, _options?: { regenerateSiteFiles?: boolean }): Promise<UnpublishResult> => ({ unpublished: true, driveId: 'drive_source', path: 'p' })),
);
vi.mock('@/lib/canvas/unpublish-page', () => ({ unpublishPage }));

const regeneratePublishedSiteFiles = vi.hoisted(() => vi.fn(async (_driveId: string) => undefined));
vi.mock('@/lib/canvas/publish-page', () => ({ regeneratePublishedSiteFiles }));

const audit = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/lib/audit/audit-log', () => ({ audit }));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { api: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } },
}));

vi.mock('@pagespace/db/schema/published-pages', () => ({
  publishedPages: { pageId: 'pp.pageId', driveId: 'pp.driveId' },
}));

vi.mock('@pagespace/db/db', () => {
  const txUpdateWhere = vi.fn().mockResolvedValue(undefined);
  const txUpdateSet = vi.fn().mockReturnValue({ where: txUpdateWhere });
  const txUpdate = vi.fn().mockReturnValue({ set: txUpdateSet });
  const txQueryPagesFindMany = vi.fn().mockResolvedValue([]);
  const txQueryPagesFindFirst = vi.fn().mockResolvedValue(undefined);
  const txQueryDrivesFindFirst = vi.fn().mockResolvedValue(undefined);
  const tx = {
    update: txUpdate,
    query: {
      pages: { findMany: txQueryPagesFindMany, findFirst: txQueryPagesFindFirst },
      drives: { findFirst: txQueryDrivesFindFirst },
    },
  };
  const transaction = vi.fn(async (fn: (t: unknown) => Promise<void>) => {
    await fn(tx);
  });
  return {
    db: {
      query: {
        drives: { findFirst: vi.fn() },
        pages: { findFirst: vi.fn(), findMany: vi.fn() },
        publishedPages: { findMany: vi.fn().mockResolvedValue([]) },
      },
      transaction,
    },
    __test__: {
      txUpdate,
      txUpdateSet,
      txUpdateWhere,
      txQueryPagesFindMany,
      txQueryPagesFindFirst,
      txQueryDrivesFindFirst,
      transaction,
    },
  };
});

vi.mock('@pagespace/db/operators', () => ({
  and: vi.fn((...args: unknown[]) => args),
  eq: vi.fn((a: unknown, b: unknown) => [a, b]),
  ne: vi.fn((a: unknown, b: unknown) => ({ _ne: true, col: a, value: b })),
  inArray: vi.fn((a: unknown, b: unknown) => ({ _inArray: true, col: a, values: b })),
  desc: vi.fn((a: unknown) => a),
  isNull: vi.fn((a: unknown) => a),
}));

vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', driveId: 'driveId', parentId: 'parentId', position: 'position', isTrashed: 'isTrashed' },
  drives: { id: 'id' },
}));

// ── Imports (after mocks) ───────────────────────────────────────────────

import { movePagesToDrive, MAX_SUBTREE_DEPTH } from '../page-cross-drive-move-service';
import { validatePageMove } from '@pagespace/lib/pages/circular-reference-guard';
import {
  findProtectedMemoryPages,
  MEMORY_PAGE_MOVE_ERROR,
} from '@pagespace/lib/memory/memory-pages';
import { logPageActivity } from '@pagespace/lib/monitoring/activity-logger';
import { scrubDriveScopedTaskAssociations } from '@/services/api/task-sync-service';
// @ts-expect-error - accessing test-only export
import { db, __test__ as dbTest } from '@pagespace/db/db';

const {
  txUpdate,
  txUpdateSet,
  txQueryPagesFindMany,
  txQueryPagesFindFirst,
  txQueryDrivesFindFirst,
  transaction: mockTransaction,
} = dbTest as Record<string, ReturnType<typeof vi.fn>>;

// ── Helpers ─────────────────────────────────────────────────────────────

const USER_ID = 'user_123';
const TARGET_DRIVE = 'drive_target';
const SOURCE_DRIVE = 'drive_source';

const sourcePage = (overrides: Record<string, unknown> = {}) => ({
  id: 'page-1',
  title: 'Source Page',
  type: 'DOCUMENT',
  driveId: SOURCE_DRIVE,
  parentId: null,
  position: 1,
  isTrashed: false,
  ...overrides,
});

const makeAuthorizer = (overrides: Record<string, unknown> = {}) => ({
  isDriveInScope: vi.fn().mockReturnValue(true),
  canAdministerDrive: vi.fn().mockResolvedValue(true),
  canEditPage: vi.fn().mockResolvedValue(true),
  canDeletePage: vi.fn().mockResolvedValue(true),
  treePermissions: vi.fn(async (ids: string[]) => new Map(ids.map((id) => [id, { canEdit: true, canDelete: true }]))),
  ...overrides,
});

/** Which pages are below which, for the tree walk, which reads a level at a time and walks the tree twice. */
const pagesBelow = (childrenOf: (id: string) => string[]) =>
  txQueryPagesFindMany.mockImplementation(async ({ where }: { where: { values: string[] } }) =>
    where.values.flatMap(childrenOf).map((id) => ({ id })));
const below = (children: Record<string, string[]>) => pagesBelow((id) => children[id] ?? []);
const chain = (length: number) => pagesBelow((id) => {
  const next = id.startsWith('deep-') ? Number(id.slice('deep-'.length)) + 1 : 0;
  return next < length ? [`deep-${next}`] : [];
});

const run = (
  params: Partial<Parameters<typeof movePagesToDrive>[0]> = {},
  authorize = makeAuthorizer(),
) =>
  movePagesToDrive({
    pageIds: ['page-1'],
    targetDriveId: TARGET_DRIVE,
    targetParentId: null,
    userId: USER_ID,
    authorize: authorize as never,
    ...params,
  });

function setupSuccessScenario() {
  vi.mocked(db.query.drives.findFirst).mockResolvedValue({ id: TARGET_DRIVE } as never);
  vi.mocked(db.query.pages.findMany).mockResolvedValue([sourcePage()] as never);
  vi.mocked(db.query.pages.findFirst).mockResolvedValue({ position: 5 } as never);
  vi.mocked(validatePageMove).mockResolvedValue({ valid: true });
  vi.mocked(findProtectedMemoryPages).mockResolvedValue(new Set<string>());
  vi.mocked(db.query.publishedPages.findMany).mockResolvedValue([] as never);
  unpublishPage.mockResolvedValue({ unpublished: true, driveId: SOURCE_DRIVE, path: 'p' });

  const txUpdateWhere = vi.fn().mockResolvedValue(undefined);
  txUpdateSet.mockReturnValue({ where: txUpdateWhere });
  txUpdate.mockReturnValue({ set: txUpdateSet });
  txQueryPagesFindMany.mockResolvedValue([]);
  txQueryPagesFindFirst.mockResolvedValue(undefined);
  txQueryDrivesFindFirst.mockResolvedValue(undefined);
  mockTransaction.mockImplementation(async (fn: (t: unknown) => Promise<void>) => {
    await fn({
      update: txUpdate,
      // The channels among the moved descendants; none here.
      select: () => ({ from: () => ({ where: async () => [] }) }),
      query: {
        pages: { findMany: txQueryPagesFindMany, findFirst: txQueryPagesFindFirst },
        drives: { findFirst: txQueryDrivesFindFirst },
      },
    });
  });
}

// ── Tests ───────────────────────────────────────────────────────────────

describe('movePagesToDrive', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupSuccessScenario();
  });

  // ── Memory page protection ────────────────────────────────────────────

  describe('memory page protection', () => {
    it('refuses to move a memory page to another drive', async () => {
      // This service is the ONLY cross-drive move path, shared by
      // /api/pages/bulk-move and the AI move_page tool. pageService.updatePage's
      // guard never runs here, so without this the REST route could relocate a
      // memory page out of the Home drive its pointers assume.
      vi.mocked(findProtectedMemoryPages).mockResolvedValue(new Set(['page-1']));

      const result = await run();

      expect(result.success).toBe(false);
      if (result.success) throw new Error('expected refusal');
      expect(result.code).toBe('MEMORY_PAGE_PROTECTED');
      expect(result.status).toBe(403);
      expect(result.message).toBe(MEMORY_PAGE_MOVE_ERROR);

      // Refused before the write, not rolled back after one.
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it('refuses the whole batch when only one page is protected', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        sourcePage({ id: 'page-1' }),
        sourcePage({ id: 'memory-bio' }),
      ] as never);
      vi.mocked(findProtectedMemoryPages).mockResolvedValue(new Set(['memory-bio']));

      const result = await run({ pageIds: ['page-1', 'memory-bio'] });

      expect(result.success).toBe(false);
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it('checks permission before revealing that a page is a memory page', async () => {
      // A caller who cannot edit the source page must not learn what it holds.
      vi.mocked(findProtectedMemoryPages).mockResolvedValue(new Set(['page-1']));
      const authorize = makeAuthorizer({ canEditPage: vi.fn().mockResolvedValue(false) });

      const result = await run({}, authorize);

      expect(result.success).toBe(false);
      if (result.success) throw new Error('expected refusal');
      expect(result.code).toBe('SOURCE_PAGE_FORBIDDEN');
      expect(findProtectedMemoryPages).not.toHaveBeenCalled();
    });
  });

  // ── Authorizer contract ───────────────────────────────────────────────

  describe('authorizer contract', () => {
    it('asks canAdministerDrive exactly once, about the TARGET drive only', async () => {
      const authorize = makeAuthorizer();

      await run({}, authorize);

      expect(authorize.canAdministerDrive).toHaveBeenCalledTimes(1);
      expect(authorize.canAdministerDrive).toHaveBeenCalledWith(TARGET_DRIVE);
      // The whole point of the chosen bar: source-drive administration is never required.
      expect(authorize.canAdministerDrive).not.toHaveBeenCalledWith(SOURCE_DRIVE);
    });

    it('asks canEditPage once per source page, in order', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        sourcePage({ id: 'page-1' }),
        sourcePage({ id: 'page-2' }),
      ] as never);
      const authorize = makeAuthorizer();

      await run({ pageIds: ['page-1', 'page-2'] }, authorize);

      expect(authorize.canEditPage).toHaveBeenCalledTimes(2);
      expect(authorize.canEditPage.mock.calls.map((c) => c[0])).toEqual(['page-1', 'page-2']);
    });

    it('fails with SOURCE_PAGE_FORBIDDEN naming the page by id, never its title, without opening a transaction', async () => {
      const page = sourcePage({ title: 'Protected Doc' });
      vi.mocked(db.query.pages.findMany).mockResolvedValue([page] as never);
      const authorize = makeAuthorizer({ canEditPage: vi.fn().mockResolvedValue(false) });

      const result = await run({}, authorize);

      expect(result).toMatchObject({ success: false, code: 'SOURCE_PAGE_FORBIDDEN', status: 403 });
      // A caller refused the edit may not be able to view the page (an Imago kept out of its drive).
      expect(result.success === false && result.message).toContain(page.id);
      expect(result.success === false && result.message).not.toContain('Protected Doc');
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it('short-circuits at the destination: canEditPage is never asked when canAdministerDrive denies', async () => {
      const authorize = makeAuthorizer({ canAdministerDrive: vi.fn().mockResolvedValue(false) });

      const result = await run({}, authorize);

      expect(result).toMatchObject({ success: false, code: 'TARGET_DRIVE_FORBIDDEN', status: 403 });
      expect(authorize.canEditPage).not.toHaveBeenCalled();
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it('fails with SOURCE_DRIVE_OUT_OF_SCOPE when a source drive is outside token scope', async () => {
      const authorize = makeAuthorizer({
        isDriveInScope: vi.fn((driveId: string) => driveId !== SOURCE_DRIVE),
      });

      const result = await run({}, authorize);

      expect(result).toMatchObject({ success: false, code: 'SOURCE_DRIVE_OUT_OF_SCOPE', status: 403 });
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it('fails with TARGET_DRIVE_OUT_OF_SCOPE before asking canAdministerDrive', async () => {
      const authorize = makeAuthorizer({
        isDriveInScope: vi.fn((driveId: string) => driveId !== TARGET_DRIVE),
      });

      const result = await run({}, authorize);

      expect(result).toMatchObject({ success: false, code: 'TARGET_DRIVE_OUT_OF_SCOPE', status: 403 });
      expect(authorize.canAdministerDrive).not.toHaveBeenCalled();
    });

    it('fails with TARGET_DRIVE_NOT_FOUND when the destination does not exist', async () => {
      vi.mocked(db.query.drives.findFirst).mockResolvedValue(undefined as never);

      const result = await run();

      expect(result).toMatchObject({ success: false, code: 'TARGET_DRIVE_NOT_FOUND', status: 404 });
    });

    it('fails with TARGET_PARENT_NOT_FOUND when the parent is not in the target drive', async () => {
      vi.mocked(db.query.pages.findFirst).mockResolvedValue(undefined as never);

      const result = await run({ targetParentId: 'nope' });

      expect(result).toMatchObject({ success: false, code: 'TARGET_PARENT_NOT_FOUND', status: 404 });
    });

    it('fails with SOURCE_PAGES_NOT_FOUND when a requested page is missing', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([] as never);

      const result = await run();

      expect(result).toMatchObject({ success: false, code: 'SOURCE_PAGES_NOT_FOUND', status: 404 });
    });

    it('fails with CIRCULAR_REFERENCE and never opens a transaction', async () => {
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ id: 'target-parent', position: 3 } as never);
      vi.mocked(validatePageMove).mockResolvedValue({
        valid: false,
        error: 'Cannot set parent: would create circular reference in page tree',
      });

      const result = await run({ targetParentId: 'target-parent' });

      expect(result).toMatchObject({ success: false, code: 'CIRCULAR_REFERENCE', status: 400 });
      expect(mockTransaction).not.toHaveBeenCalled();
    });
  });

  // ── defaultEnvId clearing (review — chatgpt-codex-connector, PR #2513) ──
  //
  // An AI_CHAT agent's `defaultEnvId` is FK'd to a `drive_envs` row that
  // belongs to the DRIVE it was assigned in — moving the page to another
  // drive without clearing it would leave the agent pointing at an
  // environment it can no longer reach, silently 404ing every spawn that
  // relies on the default until someone notices and resets it by hand.

  describe('defaultEnvId clearing on cross-drive move', () => {
    it('clears the root page\'s defaultEnvId when it actually crosses drives', async () => {
      await run();

      expect(txUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ driveId: TARGET_DRIVE, defaultEnvId: null }),
      );
    });

    it('does NOT touch defaultEnvId when the page already lives in the target drive (same-drive reparent)', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        sourcePage({ driveId: TARGET_DRIVE }),
      ] as never);

      await run();

      const rootCall = txUpdateSet.mock.calls.find((call) => call[0].driveId === TARGET_DRIVE);
      expect(rootCall?.[0]).not.toHaveProperty('defaultEnvId');
    });

    it('clears defaultEnvId on every descendant rewritten by the cascade', async () => {
      below({ 'page-1': ['child-1', 'child-2'] });

      await run();

      // Call 0 is the root move (already covered above); call 1 is the
      // single-level cascade batch.
      expect(txUpdateSet.mock.calls[1][0]).toEqual({ driveId: TARGET_DRIVE, defaultEnvId: null });
    });
  });

  // ── Descendant cascade ────────────────────────────────────────────────

  describe('descendant cascade', () => {
    const refused = {
      success: false, code: 'DESCENDANT_FORBIDDEN', status: 403, message: 'Some pages below this one can only be moved by a drive admin',
    };
    const editable = (...ids: string[]) => new Map(ids.map((id) => [id, { canEdit: true, canDelete: false }]));

    it('refuses the whole move before it writes anything when one page below may not be edited', async () => {
      below({ 'page-1': ['child-1'], 'child-1': ['grandchild-1'] });
      const authorize = makeAuthorizer({ treePermissions: vi.fn().mockResolvedValue(editable('child-1')) });

      expect(await run({}, authorize)).toEqual(refused);

      expect(authorize.treePermissions.mock.calls).toEqual([[['child-1', 'grandchild-1']]]);
      expect(authorize.canEditPage.mock.calls).toEqual([['page-1']]);
      expect(txUpdate).not.toHaveBeenCalled();
      expect(logPageActivity).not.toHaveBeenCalled();
    });

    it('asks once more for the pages it moved, and refuses one that arrived meanwhile', async () => {
      let arrived = false;
      pagesBelow((id) => (id === 'page-1' ? ['child-1', ...(arrived ? ['late'] : [])] : []));
      const authorize = makeAuthorizer({
        treePermissions: vi.fn(async () => {
          arrived = true;
          return editable('child-1');
        }),
      });

      expect(await run({}, authorize)).toEqual(refused);

      expect(authorize.treePermissions.mock.calls).toEqual([[['child-1']], [['child-1', 'late']]]);
      expect(logPageActivity).not.toHaveBeenCalled();
    });

    it('rewrites each level in a single batched update and counts descendants', async () => {
      below({ 'page-1': ['child-1', 'child-2'], 'child-1': ['grandchild-1'] });

      const result = await run();

      expect(result).toMatchObject({ success: true, descendantCount: 3 });
      // 1 root move + 1 batch for level 1 + 1 batch for level 2
      expect(txUpdate).toHaveBeenCalledTimes(3);
    });

    it('terminates on a parentId cycle, updating each node exactly once', async () => {
      // page-1 → child-1 → page-1 (a cycle the old recursive walk would follow forever)
      below({ 'page-1': ['child-1'], 'child-1': ['page-1'] });

      const result = await run();

      expect(result).toMatchObject({ success: true, descendantCount: 1 });
      // 1 root move + 1 batch for child-1; page-1 is already in `visited`.
      expect(txUpdate).toHaveBeenCalledTimes(2);
    });

    it('returns SUBTREE_TOO_DEEP as a result rather than throwing out of the transaction', async () => {
      // Every level yields one fresh node, so the walk only stops at the depth cap.
      chain(Infinity);

      const result = await run();

      expect(result).toMatchObject({ success: false, code: 'SUBTREE_TOO_DEEP', status: 400 });
      expect(result.success === false && result.message).toContain(String(MAX_SUBTREE_DEPTH));
    });

    // Boundary: the cap exists to catch a parentId cycle, not to reject deep
    // trees. Firing it one level early would roll back a move in which every
    // node had already been rewritten — the worst possible moment to abort.
    it('migrates a subtree exactly MAX_SUBTREE_DEPTH levels deep in full', async () => {
      chain(MAX_SUBTREE_DEPTH);

      const result = await run();

      expect(result).toMatchObject({ success: true, descendantCount: MAX_SUBTREE_DEPTH });
    });

    it('rejects one level deeper than the cap', async () => {
      chain(MAX_SUBTREE_DEPTH + 1);

      const result = await run();

      expect(result).toMatchObject({ success: false, code: 'SUBTREE_TOO_DEEP' });
    });

    it('does not walk the tree at all when the page already lives in the target drive', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        sourcePage({ driveId: TARGET_DRIVE }),
      ] as never);

      const result = await run();

      expect(result).toMatchObject({ success: true, descendantCount: 0 });
      expect(txQueryPagesFindMany).not.toHaveBeenCalled();
      expect(txUpdate).toHaveBeenCalledTimes(1);
    });

    it('does not re-drive a source page that is a descendant of another source page', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        sourcePage({ id: 'parent-page' }),
        sourcePage({ id: 'child-page' }),
      ] as never);
      // The first cascade level returns a page that is itself a move root.
      below({ 'parent-page': ['child-page'] });

      const result = await run({ pageIds: ['parent-page', 'child-page'] });

      expect(result).toMatchObject({ success: true, descendantCount: 0 });
      // 2 root moves only — no cascade batch, because the sole child was a seeded root.
      expect(txUpdate).toHaveBeenCalledTimes(2);
    });

    it('includes trashed descendants (no isTrashed predicate on the walk)', async () => {
      below({ 'page-1': ['trashed-child'] });

      await run();

      const walkArgs = txQueryPagesFindMany.mock.calls[0][0];
      expect(JSON.stringify(walkArgs)).not.toContain('isTrashed');
    });
  });

  describe('drive-scoped task associations', () => {
    // Nothing previously asserted this wiring, so removing the call would have
    // reverted the behavior with the suite still green.
    it('scrubs the moved roots AND every cascaded descendant', async () => {
      below({ 'page-1': ['child-1'], 'child-1': ['grandchild-1'] });

      await run();

      expect(scrubDriveScopedTaskAssociations).toHaveBeenCalledWith(
        expect.anything(),
        { pageIds: ['page-1', 'child-1', 'grandchild-1'], targetDriveId: TARGET_DRIVE },
      );
    });

    // A same-drive bulk-move never crosses a boundary, so nothing is drive-stale.
    it('does not scrub when the page already lives in the target drive', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        sourcePage({ driveId: TARGET_DRIVE }),
      ] as never);

      await run();

      expect(scrubDriveScopedTaskAssociations).not.toHaveBeenCalled();
    });
  });

  // ── Home page invariant ───────────────────────────────────────────────

  describe('home page invariant', () => {
    it('clears homePageId when the home page leaves the source drive', async () => {
      txQueryDrivesFindFirst.mockResolvedValue({ homePageId: 'page-1' });
      txQueryPagesFindFirst.mockResolvedValue(undefined);

      const result = await run();

      expect(txUpdateSet).toHaveBeenCalledWith({ homePageId: null });
      expect(result.success === true && result.clearedHomePageDriveIds).toEqual([SOURCE_DRIVE]);
    });

    it('clears homePageId when the home page leaves as a DESCENDANT of the moved subtree', async () => {
      // The home page is not a move root — it goes along with the cascade.
      below({ 'page-1': ['home-child'] });
      txQueryDrivesFindFirst.mockResolvedValue({ homePageId: 'home-child' });
      txQueryPagesFindFirst.mockResolvedValue(undefined);

      const result = await run();

      expect(result.success === true && result.clearedHomePageDriveIds).toEqual([SOURCE_DRIVE]);
    });

    it('leaves homePageId untouched when the home page stays put', async () => {
      txQueryDrivesFindFirst.mockResolvedValue({ homePageId: 'page-still-here' });
      txQueryPagesFindFirst.mockResolvedValue({ id: 'page-still-here' });

      const result = await run();

      expect(txUpdateSet).not.toHaveBeenCalledWith({ homePageId: null });
      expect(result.success === true && result.clearedHomePageDriveIds).toEqual([]);
    });
  });

  // ── Published pages leaving their drive ───────────────────────────────

  describe('unpublishing from the drive a page left', () => {
    it('unpublishes a published moved page from its old drive, after the move commits', async () => {
      vi.mocked(db.query.publishedPages.findMany).mockResolvedValue([{ pageId: 'page-1' }] as never);

      const result = await run();

      expect(unpublishPage).toHaveBeenCalledWith('page-1', { regenerateSiteFiles: false });
      expect(mockTransaction.mock.invocationCallOrder[0]).toBeLessThan(unpublishPage.mock.invocationCallOrder[0]);
      expect(result.success === true && result.unpublishedPageIds).toEqual(['page-1']);
    });

    it('looks for rows of every crossed page — descendants included — not under the destination drive', async () => {
      below({ 'page-1': ['child-1'] });

      await run();

      const where = vi.mocked(db.query.publishedPages.findMany).mock.calls[0][0]?.where as unknown as unknown[];
      expect(where).toEqual([
        { _inArray: true, col: 'pp.pageId', values: ['page-1', 'child-1'] },
        { _ne: true, col: 'pp.driveId', value: TARGET_DRIVE },
      ]);
    });

    it('unpublishes a published DESCENDANT of the moved subtree', async () => {
      below({ 'page-1': ['child-1'] });
      vi.mocked(db.query.publishedPages.findMany).mockResolvedValue([{ pageId: 'child-1' }] as never);

      const result = await run();

      expect(unpublishPage).toHaveBeenCalledWith('child-1', { regenerateSiteFiles: false });
      expect(result.success === true && result.unpublishedPageIds).toEqual(['child-1']);
    });

    it('audits each unpublish as a data.delete by the moving user, with the cross-drive-move reason', async () => {
      vi.mocked(db.query.publishedPages.findMany).mockResolvedValue([{ pageId: 'page-1' }] as never);

      await run();

      expect(audit).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledWith({
        eventType: 'data.delete',
        userId: USER_ID,
        resourceType: 'page',
        resourceId: 'page-1',
        details: { operation: 'unpublish', reason: 'cross_drive_move', previousDriveId: SOURCE_DRIVE, targetDriveId: TARGET_DRIVE },
      });
    });

    it('rebuilds each old drive\'s site files once, however many of its pages were unpublished', async () => {
      below({ 'page-1': ['child-1', 'child-2'] });
      vi.mocked(db.query.publishedPages.findMany).mockResolvedValue(
        [{ pageId: 'page-1' }, { pageId: 'child-1' }, { pageId: 'child-2' }] as never,
      );
      unpublishPage
        .mockResolvedValueOnce({ unpublished: true, driveId: 'drive-a', path: 'a' })
        .mockResolvedValueOnce({ unpublished: true, driveId: 'drive-a', path: 'b' })
        .mockResolvedValueOnce({ unpublished: true, driveId: 'drive-b', path: 'c' });

      await run();

      expect(regeneratePublishedSiteFiles.mock.calls.map(([id]) => id)).toEqual(['drive-a', 'drive-b']);
    });

    it('neither audits nor rebuilds for a page that turned out not to be published', async () => {
      vi.mocked(db.query.publishedPages.findMany).mockResolvedValue([{ pageId: 'page-1' }] as never);
      unpublishPage.mockResolvedValueOnce({ unpublished: false });

      const result = await run();

      expect(audit).not.toHaveBeenCalled();
      expect(regeneratePublishedSiteFiles).not.toHaveBeenCalled();
      expect(result.success === true && result.unpublishedPageIds).toEqual([]);
    });

    it('still reports the committed move as done when the published-page lookup fails', async () => {
      vi.mocked(db.query.publishedPages.findMany).mockRejectedValue(new Error('db blip'));

      const result = await run();

      expect(result).toMatchObject({ success: true, unpublishedPageIds: [] });
      expect(unpublishPage).not.toHaveBeenCalled();
      expect(logPageActivity).toHaveBeenCalled();
    });

    it('does not unpublish anything when nothing moved was published', async () => {
      const result = await run();

      expect(unpublishPage).not.toHaveBeenCalled();
      expect(result.success === true && result.unpublishedPageIds).toEqual([]);
    });

    it('does not look for published rows on a move within the same drive', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([sourcePage({ driveId: TARGET_DRIVE })] as never);

      await run();

      expect(db.query.publishedPages.findMany).not.toHaveBeenCalled();
      expect(unpublishPage).not.toHaveBeenCalled();
    });

    it('still reports the move as done when an unpublish fails, and goes on to the next page', async () => {
      below({ 'page-1': ['child-1'] });
      vi.mocked(db.query.publishedPages.findMany).mockResolvedValue([{ pageId: 'page-1' }, { pageId: 'child-1' }] as never);
      unpublishPage.mockRejectedValueOnce(new Error('storage down'));

      const result = await run();

      expect(unpublishPage).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ success: true, unpublishedPageIds: ['child-1'] });
      expect(audit).toHaveBeenCalledTimes(1);
    });

    it('does not unpublish when the move is refused', async () => {
      vi.mocked(db.query.publishedPages.findMany).mockResolvedValue([{ pageId: 'page-1' }] as never);
      checkDriveMayLoosen.mockResolvedValueOnce({ lapsed: true });

      const result = await run();

      expect(result.success).toBe(false);
      expect(unpublishPage).not.toHaveBeenCalled();
    });
  });

  // ── Positions, result shape and activity ──────────────────────────────

  describe('positions and result', () => {
    it('appends after the last page in the target parent', async () => {
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({ position: 10 } as never);

      const result = await run();

      expect(txUpdateSet.mock.calls[0][0].position).toBe(11);
      expect(result.success === true && result.moved[0].position).toBe(11);
    });

    it('starts at position 1 when the target parent is empty', async () => {
      vi.mocked(db.query.pages.findFirst).mockResolvedValue(undefined as never);

      await run();

      expect(txUpdateSet.mock.calls[0][0].position).toBe(1);
    });

    it('reports every affected drive — target and all sources', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        sourcePage({ id: 'page-1', driveId: 'drive-a' }),
        sourcePage({ id: 'page-2', driveId: 'drive-b' }),
      ] as never);

      const result = await run({ pageIds: ['page-1', 'page-2'] });

      expect(result.success === true && result.affectedDriveIds.sort()).toEqual(
        [TARGET_DRIVE, 'drive-a', 'drive-b'].sort(),
      );
    });

    it('returns the previous location so the caller can explain or undo the move', async () => {
      const result = await run();

      expect(result.success === true && result.moved[0]).toMatchObject({
        id: 'page-1',
        title: 'Source Page',
        previousDriveId: SOURCE_DRIVE,
        previousParentId: null,
      });
    });
  });

  describe('activity', () => {
    it('logs a move per page with drive transition and one shared change group', async () => {
      vi.mocked(db.query.pages.findMany).mockResolvedValue([
        sourcePage({ id: 'page-1' }),
        sourcePage({ id: 'page-2' }),
      ] as never);

      await run({ pageIds: ['page-1', 'page-2'] });

      expect(logPageActivity).toHaveBeenCalledTimes(2);
      expect(logPageActivity).toHaveBeenCalledWith(
        USER_ID,
        'move',
        expect.objectContaining({ id: 'page-1', driveId: TARGET_DRIVE }),
        expect.objectContaining({
          changeGroupId: 'change-group-123',
          updatedFields: ['driveId', 'parentId', 'position'],
          previousValues: { driveId: SOURCE_DRIVE, parentId: null },
          newValues: { driveId: TARGET_DRIVE, parentId: null },
        }),
      );
    });

    it('threads AI attribution through the shared seam', async () => {
      await run({
        activity: {
          isAiGenerated: true,
          aiProvider: 'openrouter',
          aiModel: 'claude-opus-5',
          aiConversationId: 'conv-1',
          changeGroupType: 'ai',
          metadata: { crossDriveMove: true },
        },
      });

      expect(logPageActivity).toHaveBeenCalledWith(
        USER_ID,
        'move',
        expect.anything(),
        expect.objectContaining({
          isAiGenerated: true,
          aiProvider: 'openrouter',
          aiModel: 'claude-opus-5',
          aiConversationId: 'conv-1',
          changeGroupType: 'ai',
          metadata: expect.objectContaining({ crossDriveMove: true }),
        }),
      );
    });

    it('defaults changeGroupType to user when no activity options are given', async () => {
      await run();

      expect(logPageActivity).toHaveBeenCalledWith(
        USER_ID,
        'move',
        expect.anything(),
        expect.objectContaining({ changeGroupType: 'user' }),
      );
    });
  });

  describe('error propagation', () => {
    it('lets a genuine transaction failure escape (the route maps it to a 500)', async () => {
      mockTransaction.mockRejectedValueOnce(new Error('Database error'));

      await expect(run()).rejects.toThrow('Database error');
    });
  });
});
