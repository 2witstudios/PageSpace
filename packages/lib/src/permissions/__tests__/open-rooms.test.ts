import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';

const inDrive = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('@pagespace/db/db', () => ({
  db: { select: () => ({ from: () => ({ where: async () => inDrive.ids.map((id) => ({ id })) }) }) },
}));
vi.mock('../permissions', () => ({ getUsersWhoCanViewPage: vi.fn() }));

import { findLostPageRooms } from '../open-rooms';
import { getUsersWhoCanViewPage } from '../permissions';

const viewers = vi.mocked(getUsersWhoCanViewPage);

describe('findLostPageRooms when the people of a page cannot be read', () => {
  const [pageId, person] = [createId(), createId()];
  beforeEach(() => {
    viewers.mockReset();
    inDrive.ids = [pageId];
  });
  const lost = () => findLostPageRooms(createId(), new Map([[pageId, new Set([person])]]));

  it('should ask once more, and leave them when they can view it', async () => {
    viewers.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce(new Set([person]));
    expect(await lost()).toEqual([]);
    expect(viewers).toHaveBeenCalledTimes(2);
  });

  it('should take them out when that fails too', async () => {
    viewers.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce(new Set());
    expect(await lost()).toEqual([{ userId: person, room: pageId, pageId }]);
    expect(viewers).toHaveBeenCalledTimes(2);
  });

  it('should ask only once when it can be read', async () => {
    viewers.mockResolvedValueOnce(new Set([person]));
    expect(await lost()).toEqual([]);
    expect(viewers).toHaveBeenCalledTimes(1);
  });
});
