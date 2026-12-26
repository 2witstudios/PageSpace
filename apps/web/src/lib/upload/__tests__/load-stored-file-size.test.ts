import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ rows: vi.fn(), where: vi.fn() }));

vi.mock('@pagespace/db/db', () => ({
  db: { select: () => ({ from: () => ({ where: (condition: unknown) => { mocks.where(condition); return { limit: mocks.rows }; } }) }) },
}));
vi.mock('@pagespace/db/operators', () => ({ eq: (_column: unknown, value: unknown) => value, inArray: vi.fn() }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));

import { loadStoredFileSize } from '../stored-content-hash';

const HASH = 'a'.repeat(64);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rows.mockResolvedValue([{ sizeBytes: 50_233_450 }]);
});

describe('loadStoredFileSize', () => {
  it.each([HASH, `files/${HASH}/original`])('reads the exact size by content hash from %s', async (filePath) => {
    expect(await loadStoredFileSize(filePath)).toBe(50_233_450);
    expect(mocks.where).toHaveBeenCalledWith(HASH);
  });

  it('given no files row, should be null', async () => {
    mocks.rows.mockResolvedValue([]);
    expect(await loadStoredFileSize(HASH)).toBeNull();
  });

  it('given a path that is not a content hash, should be null without a query', async () => {
    expect(await loadStoredFileSize('uploads/legacy.mov')).toBeNull();
    expect(mocks.rows).not.toHaveBeenCalled();
  });
});
