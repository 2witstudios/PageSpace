import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'socket.io';

vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { realtime: { error: vi.fn() } } }));
vi.mock('@pagespace/lib/permissions/permissions', () => ({ getUsersWhoCanViewPage: vi.fn() }));

import { loggers } from '@pagespace/lib/logging/logger-config';
import { getUsersWhoCanViewPage } from '@pagespace/lib/permissions/permissions';
import { emitToPageViewers, pageOfDriveEvent } from '../page-audience';

const ROOM = 'drive:drive_1';
const viewersOf = (byPage: Record<string, string[]>) =>
  vi.mocked(getUsersWhoCanViewPage).mockImplementation(async (pageId, candidates) =>
    new Set(candidates.filter((id) => byPage[pageId]?.includes(id))));

/** A server whose one room holds a socket per entry of `people` (null: a socket with no person). */
const serverWith = (people: Record<string, string | null>) => {
  const emits = Object.fromEntries(Object.keys(people).map((id) => [id, vi.fn()]));
  const sockets = new Map(Object.entries(people).map(([id, userId]) => [id, { data: userId ? { user: { id: userId } } : {}, emit: emits[id] }]));
  const rooms = new Map([[ROOM, new Set([...sockets.keys(), 'gone'])]]);
  return { io: { sockets: { sockets, adapter: { rooms } } } as unknown as Server, emits, rooms };
};

beforeEach(() => vi.clearAllMocks());

describe('pageOfDriveEvent', () => {
  it.each([
    ['drive:d1', { pageId: 'p1' }, 'p1'],
    ['activity:drive:d1', { pageId: 'p1' }, 'p1'],
    ['activity:drive:d1', { pageId: null }, null],
    ['drive:d1', { pageId: '' }, null],
    ['drive:d1:calendar', { pageId: 'p1' }, null],
    ['activity:page:p1', { pageId: 'p1' }, null],
    ['drive:d1', null, null],
    ['drive:d1', 'text', null],
  ])('%s with %j is about page %s', (room, payload, expected) => {
    expect(pageOfDriveEvent(room, payload)).toBe(expected);
  });
});

describe('emitToPageViewers', () => {
  it('reaches every socket of the people who can view the page, and nobody else', async () => {
    const { io, emits } = serverWith({ a1: 'ana', a2: 'ana', b1: 'ben', none: null });
    viewersOf({ p1: ['ana'] });

    await emitToPageViewers(io, ROOM, 'page:updated', 'p1', () => ({ pageId: 'p1' }));

    for (const id of ['a1', 'a2']) expect(emits[id].mock.calls).toEqual([['page:updated', { pageId: 'p1' }]]);
    for (const id of ['b1', 'none']) expect(emits[id]).not.toHaveBeenCalled();
    expect(vi.mocked(getUsersWhoCanViewPage).mock.calls).toEqual([['p1', ['ana', 'ben'], { trashedToo: true }]]);
  });

  it('names the parent page only to people who can view it', async () => {
    const { io, emits } = serverWith({ a1: 'ana', b1: 'ben' });
    viewersOf({ p1: ['ana', 'ben'], parent: ['ana'] });

    await emitToPageViewers(io, ROOM, 'page:moved', 'p1', () => ({ pageId: 'p1', parentId: 'parent' }));

    expect(emits.a1).toHaveBeenCalledWith('page:moved', { pageId: 'p1', parentId: 'parent' });
    expect(emits.b1).toHaveBeenCalledWith('page:moved', { pageId: 'p1' });
  });

  it('sends the payload as it is once the audience is known', async () => {
    const { io, emits } = serverWith({ a1: 'ana' });
    let viewers = ['old'];
    vi.mocked(getUsersWhoCanViewPage).mockImplementation(async () => { viewers = ['new']; return new Set(['ana']); });

    await emitToPageViewers(io, ROOM, 'presence:page_viewers', 'p1', () => ({ pageId: 'p1', viewers }));

    expect(emits.a1).toHaveBeenCalledWith('presence:page_viewers', { pageId: 'p1', viewers: ['new'] });
  });

  it('skips someone who left the room while the audience was resolved', async () => {
    const { io, emits, rooms } = serverWith({ a1: 'ana' });
    vi.mocked(getUsersWhoCanViewPage).mockImplementation(async () => { rooms.delete(ROOM); return new Set(['ana']); });
    await emitToPageViewers(io, ROOM, 'page:updated', 'p1', () => ({ pageId: 'p1' }));
    expect(emits.a1).not.toHaveBeenCalled();
  });

  it('asks nothing for an empty room, and sends nothing when nobody there can view the page', async () => {
    const { io, emits } = serverWith({ a1: 'ana' });
    viewersOf({});
    await emitToPageViewers(io, 'drive:empty', 'page:updated', 'p1', () => ({ pageId: 'p1' }));
    expect(getUsersWhoCanViewPage).not.toHaveBeenCalled();
    await emitToPageViewers(io, ROOM, 'page:updated', 'p1', () => ({ pageId: 'p1' }));
    expect(emits.a1).not.toHaveBeenCalled();
  });

  it('sends nothing and does not throw when the audience cannot be resolved', async () => {
    const { io, emits } = serverWith({ a1: 'ana' });
    vi.mocked(getUsersWhoCanViewPage).mockRejectedValue(new Error('down'));
    await emitToPageViewers(io, ROOM, 'page:updated', 'p1', () => ({ pageId: 'p1' }));
    expect(emits.a1).not.toHaveBeenCalled();
    expect(loggers.realtime.error).toHaveBeenCalled();
  });
});
