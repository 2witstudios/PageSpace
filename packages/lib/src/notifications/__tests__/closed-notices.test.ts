import { beforeEach, describe, expect, it, vi } from 'vitest';

const { rows, getGrantedViewablePages } = vi.hoisted(() => ({
  rows: [] as { id: string; type: string; pageId: string | null; taskPageId: string | null }[],
  getGrantedViewablePages: vi.fn(),
}));
vi.mock('@pagespace/db/db', () => ({
  db: { select: () => ({ from: () => ({ leftJoin: () => ({ where: async () => rows }) }) }) },
}));
vi.mock('../../permissions/permissions', () => ({ getGrantedViewablePages }));

import { getClosedNoticeIds } from '../closed-notices';

const mentions = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: `notice-${i}`, type: 'MENTION', pageId: `page-${i}`, taskPageId: null }));

beforeEach(() => {
  vi.clearAllMocks();
  rows.length = 0;
});

describe('getClosedNoticeIds', () => {
  it('should ask about any number of pages in bounded queries, and lose none of them', async () => {
    rows.push(...mentions(450));
    const asked: string[][] = [];

    const closed = await getClosedNoticeIds('user-1', {
      readViewable: async (pageIds) => {
        asked.push(pageIds);
        return new Set(pageIds.filter((id) => id !== 'page-0' && id !== 'page-449'));
      },
    });

    expect(closed).toEqual(['notice-0', 'notice-449']);
    expect(asked.map((pageIds) => pageIds.length)).toEqual([200, 200, 50]);
    expect(new Set(asked.flat()).size).toBe(450);
  });

  it('should fail when the check fails, instead of calling every notice closed', async () => {
    rows.push(...mentions(1));
    // As the real check does: it throws only for a caller that asks it to, else it answers no page
    getGrantedViewablePages.mockImplementation(async (_userId: string, _pageIds: string[], options?: { throwOnError?: boolean }) => {
      if (options?.throwOnError) throw new Error('database down');
      return new Set();
    });

    await expect(getClosedNoticeIds('user-1')).rejects.toThrow('database down');
  });
});
