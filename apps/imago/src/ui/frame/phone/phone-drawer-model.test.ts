import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { stageFor } from '../stage/stage';
import {
  drawerCounts,
  drawerHousekeeping,
  drawerRows,
  drawerSectionFor,
  drawerStageFor,
  drawerTap,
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
        ['chat', 'Home', 'home', '/d1', false],
        ['files', 'Pages', 'files', '/d1/files', true],
        ['messages', 'Messages', 'messages', '/d1/messages', false],
        ['tasks', 'Tasks', 'tasks', '/d1/tasks', false],
        ['calendar', 'Calendar', 'calendar', '/d1/calendar/view', false],
        ['agents', 'Console', 'console', '/d1/agents', false],
      ],
    });
  });

  test('counts and names', () => {
    const rows = drawerRows('d1', 'chat', drawerCounts({ dms: 2, channels: 3, files: 1, tasks: 0, calendar: 4 }));
    assert({
      given: 'unread messages, file mentions, invites and no tasks',
      should: 'count each section and name it with its count, none on a zero',
      actual: rows.map((row) => [row.count, row.name]),
      expected: [
        [0, 'Home'],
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

  test('stages with no row fall back to Home', () => {
    assert({
      given: 'the account, the notifications, Drive settings and Trash',
      should: 'open on Home',
      actual: ['/account', '/notifications', '/d1/settings', '/d1/trash'].map((path) => drawerSectionFor(stageFor(path))),
      expected: ['chat', 'chat', 'chat', 'chat'],
    });
  });
});

describe('drawerTap()', () => {
  const [home, pages] = drawerRows('d1', 'chat', {});

  test('another section swaps the list', () => {
    assert({
      given: 'a tap on Pages while Home is selected',
      should: 'select Pages without navigating',
      actual: pages === undefined ? null : drawerTap(pages),
      expected: { kind: 'select', section: 'files' },
    });
  });

  test('the selected section lands on its route', () => {
    assert({
      given: 'a tap on Home while Home is selected',
      should: 'navigate to the drive home',
      actual: home === undefined ? null : drawerTap(home),
      expected: { kind: 'navigate', href: '/d1' },
    });
  });

  test('no drive', () => {
    const [row] = drawerRows(null, 'chat', {});
    assert({ given: 'a row with no drive', should: 'do nothing', actual: row === undefined ? null : drawerTap(row), expected: { kind: 'none' } });
  });
});

describe('drawerStageFor()', () => {
  const page = stageFor('/d1/files/p1');

  test('the URL section keeps its selection', () => {
    assert({ given: 'Files selected on a Files page', should: 'keep the route stage', actual: drawerStageFor(page, 'files', 'd1'), expected: page });
  });

  test('a driveless address lists the drawer\u2019s drive', () => {
    assert({
      given: 'Files selected on /p/p1 (a page with no drive in its address) in the Home drive\u2019s drawer',
      should: 'list the Home drive\u2019s tree, the page still marked',
      actual: drawerStageFor(stageFor('/p/p1'), 'files', 'home'),
      expected: { ...stageFor('/p/p1'), driveId: 'home' },
    });
  });

  test('another section shows as its landing route', () => {
    assert({
      given: 'Tasks selected on a Files page',
      should: 'show the Tasks list of the drive, nothing open',
      actual: drawerStageFor(page, 'tasks', 'd1'),
      expected: { driveId: 'd1', section: 'tasks', list: 'list', object: null },
    });
  });

  test('a landing route that opens a screen', () => {
    assert({
      given: 'Calendar selected on a Files page, and Tasks with no drive',
      should: 'show Calendar as its row\u2019s route opens it (the calendar screen beside its pane), and Tasks with nothing open',
      actual: [drawerStageFor(page, 'calendar', 'd1'), drawerStageFor(page, 'tasks', null)],
      expected: [stageFor('/d1/calendar/view'), { driveId: null, section: 'tasks', list: 'list', object: null }],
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
