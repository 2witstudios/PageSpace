import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { stageFor } from '../stage/stage';
import {
  drawerCounts,
  drawerHousekeeping,
  drawerListStage,
  drawerRows,
  drawerSectionFor,
  drawerUnread,
  openSidebarName,
} from './phone-drawer-model';

describe('drawerRows()', () => {
  test('the spine as rows, from the rail data', () => {
    assert({
      given: 'a drive with Files selected',
      should: 'list Home, Pages, Messages, Tasks, Calendar and Console in order, each landing in the drive',
      actual: drawerRows('d1', 'files', {}).map((row) => [row.id, row.label, row.icon, row.href, row.selected]),
      expected: [
        ['chat', 'Chat', 'home', '/d1', false],
        ['files', 'Pages', 'files', '/d1/files', true],
        ['messages', 'Messages', 'messages', '/d1/messages', false],
        ['tasks', 'Tasks', 'tasks', '/d1/tasks', false],
        ['calendar', 'Calendar', 'calendar', '/d1/calendar/view', false],
        ['agents', 'Console', 'console', '/d1/agents', false],
      ],
    });
  });

  test('the list of chats, behind the Chat row', () => {
    const historyOf = (path: string) => drawerRows('d1', 'chat', {}, stageFor(path)).map((row) => row.history).filter((entry) => entry !== undefined);
    assert({
      given: 'the chat with every drive in view, then the list of chats itself',
      should: 'give only Chat a history address, on the same drive choice, current on the list',
      actual: [historyOf('/d1?scope=all'), historyOf('/d1?list=chats')],
      expected: [[{ href: '/d1?scope=all&list=chats', current: false }], [{ href: '/d1?list=chats', current: true }]],
    });
  });

  test('counts and names', () => {
    const rows = drawerRows('d1', 'chat', drawerCounts({ dms: 2, channels: 3, files: 1, tasks: 0, calendar: 4 }));
    assert({
      given: 'unread messages, file mentions, invites and no tasks',
      should: 'count each section and name it with its count, none on a zero',
      actual: rows.map((row) => [row.count, row.name]),
      expected: [
        [0, 'Chat'],
        [1, 'Pages, 1 unread'],
        [5, 'Messages, 5 unread'],
        [0, 'Tasks'],
        [4, 'Calendar, 4 unread'],
        [0, 'Console'],
      ],
    });
  });

  test('no drive', () => {
    assert({
      given: 'no drive to link into',
      should: 'give every row a null href',
      actual: drawerRows(null, 'chat', {}).every((row) => row.href === null),
      expected: true,
    });
  });
});

describe('drawerSectionFor()', () => {
  test('the URL picks the section', () => {
    assert({
      given: 'a page in Files, a channel list, a DM, the Console and the calendar screen',
      should: 'open on that section, DMs on Messages',
      actual: ['/d1/files/p1', '/d1/messages', '/dm/c1', '/d1/agents', '/d1/calendar/view'].map((path) => drawerSectionFor(stageFor(path))),
      expected: ['files', 'messages', 'messages', 'agents', 'calendar'],
    });
  });

  test('stages with no row', () => {
    assert({
      given: 'the account, the notifications, Drive settings and Trash',
      should: 'be in no section, so no row is marked',
      actual: ['/account', '/notifications', '/d1/settings', '/d1/trash'].map((path) => drawerSectionFor(stageFor(path))),
      expected: [null, null, null, null],
    });
  });
});

describe('drawerListStage()', () => {
  test('a section lists itself', () => {
    const paths = ['/d1/files/p1', '/p/p1', '/dm/c1', '/d1/calendar/view', '/d1?list=chats'];
    assert({
      given: 'an open page, a page with no drive in its address, a DM and the calendar',
      should: 'keep the route\u2019s own stage, so what is open stays marked',
      actual: paths.map((path) => drawerListStage(stageFor(path), 'd1')),
      expected: paths.map(stageFor),
    });
  });

  test('a stage with no row', () => {
    assert({
      given: 'Drive settings, then the account before any drive exists',
      should: 'list the drive\u2019s chats, then a driveless chat',
      actual: [drawerListStage(stageFor('/d1/settings'), 'd1'), drawerListStage(stageFor('/account'), null)].map(({ driveId, section, object }) => [driveId, section, object]),
      expected: [['d1', 'chat', null], [null, 'chat', null]],
    });
  });
});

describe('drawerHousekeeping()', () => {
  test('Drive settings and the housekeeping tools', () => {
    assert({
      given: 'a drive',
      should: 'list Drive settings, Workflows, Activity, Members and Trash',
      actual: drawerHousekeeping('d1').map((entry) => [entry.label, entry.href]),
      expected: [
        ['Drive settings', '/d1/settings'],
        ['Workflows', '/d1/workflows'],
        ['Activity', '/d1/activity'],
        ['Members', '/d1/members'],
        ['Trash', '/d1/trash'],
      ],
    });
  });
});

describe('drawerUnread() and openSidebarName()', () => {
  test('everything the drawer counts', () => {
    const unread = drawerUnread(drawerCounts({ dms: 1, channels: 2, files: 1, tasks: 1, calendar: 1 }), 2);
    assert({
      given: 'messages, mentions, tasks, invites and notifications',
      should: 'sum them into the opener name',
      actual: [unread, openSidebarName(unread)],
      expected: [8, 'Open sidebar, 8 unread'],
    });
  });

  test('nothing unread', () => {
    assert({
      given: 'no badges and no notifications',
      should: 'name the opener plainly',
      actual: openSidebarName(drawerUnread(drawerCounts(undefined), 0)),
      expected: 'Open sidebar',
    });
  });
});
