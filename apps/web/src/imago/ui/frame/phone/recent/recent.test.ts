import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { stageFor } from '../../stage/stage';
import { heldRecent, openRecentKey, pickRecent, recentItems } from './recent';

const pages = [
  { id: 'plan', title: 'Plan', type: 'DOCUMENT' as const, driveId: 'd1', viewedAt: '2026-10-12T10:00:00.000Z' },
  { id: 'ops', title: 'ops', type: 'CHANNEL' as const, driveId: 'd2', viewedAt: '2026-10-12T07:00:00.000Z' },
  { id: 'todo', title: 'To do', type: 'TASK_LIST' as const, driveId: 'd1', viewedAt: '2026-10-12T06:00:00.000Z' },
];
const threads = [
  { id: 'c-ada', name: 'Ada', avatarUrl: null, lastMessageAt: '2026-10-12T09:00:00.000Z' },
  { id: 'c-new', name: 'Nobody yet', avatarUrl: null, lastMessageAt: null },
];
const chats = [{ id: 'chat-1', title: 'Q3 launch', updatedAt: '2026-10-12T08:00:00.000Z' }];

describe('recentItems()', () => {
  test('every kind, newest first', () => {
    assert({
      given: 'viewed pages in two drives, DMs and chats, with every drive in view',
      should: 'order them by when they were last opened or active, each at its own section\u2019s address, a DM with no message left out',
      actual: recentItems({ pages, threads, chats, driveId: null }).map((item) => [item.key, item.title, item.href]),
      expected: [
        ['page:plan', 'Plan', '/d1/files/plan?scope=all'],
        ['dm:c-ada', 'Ada', '/dm/c-ada'],
        ['chat:chat-1', 'Q3 launch', null],
        ['page:ops', '#ops', '/d2/messages/ops?scope=all'],
        ['page:todo', 'To do', '/d1/tasks/todo?scope=all'],
      ],
    });
  });

  test('one drive in view', () => {
    assert({
      given: 'one drive chosen',
      should: 'keep every drive\u2019s pages, DMs and chats, each opening with the choice as it is',
      actual: recentItems({ pages, threads, chats, driveId: 'd1' }).map((item) => [item.key, item.href]),
      expected: [
        ['page:plan', '/d1/files/plan'],
        ['dm:c-ada', '/dm/c-ada?scope=drive%3Ad1'],
        ['chat:chat-1', null],
        ['page:ops', '/d2/messages/ops?scope=drive%3Ad1'],
        ['page:todo', '/d1/tasks/todo'],
      ],
    });
  });
});

describe('openRecentKey()', () => {
  test('what is on the screen', () => {
    assert({
      given: 'a page, a channel, a DM, the chat, the list of chats, and a section\u2019s own screen',
      should: 'name the item that is open, and nothing where a list is',
      actual: ['/d1/files/plan', '/d1/messages/ops', '/dm/c-ada', '/d1', '/d1?list=chats', '/d1/tasks'].map((path) => openRecentKey(stageFor(path), 'chat-1')),
      expected: ['page:plan', 'page:ops', 'dm:c-ada', 'chat:chat-1', null, null],
    });
  });
});

describe('pickRecent() and heldRecent()', () => {
  const items = Array.from({ length: 8 }, (_, at) => ({ key: `page:${at}`, kind: 'page' as const, id: String(at), title: String(at), at: '', href: '/' }));

  test('five, without the open one', () => {
    assert({
      given: 'eight items with the second open',
      should: 'pick the first five others',
      actual: pickRecent(items, 'page:1'),
      expected: ['page:0', 'page:2', 'page:3', 'page:4', 'page:5'],
    });
  });

  test('the order holds while the sidebar is open', () => {
    const later = [items[5], items[4], items[0]].filter((item) => item !== undefined);
    assert({
      given: 'a newer answer in another order, without two of the picked items',
      should: 'keep the picked order, bring in nothing new, and drop what the server no longer lists',
      actual: heldRecent(later, ['page:0', 'page:2', 'page:3', 'page:4', 'page:5']).map((item) => item.key),
      expected: ['page:0', 'page:4', 'page:5'],
    });
  });
});
