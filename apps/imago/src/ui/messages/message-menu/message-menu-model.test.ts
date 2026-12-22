import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import type { ObjectMenuGroups } from '../../components/object-menu/object-menu-model';
import { messageMenuGroups, type MessageMenuState } from './message-menu-model';

const noop = () => undefined;

const state = (overrides: Partial<MessageMenuState> = {}): MessageMenuState => ({
  kind: 'channel',
  name: 'general',
  href: '/d1/messages/general',
  unreadCount: 0,
  browserTabs: true,
  isFavorite: false,
  canBlock: false,
  markRead: noop,
  toggleFavorite: noop,
  report: noop,
  block: noop,
  ...overrides,
});

/** Each entry as "label" (a link adds "→", a new tab "↗", danger "!"). */
const shapeOf = (groups: ObjectMenuGroups): string[][] =>
  groups.map((group) =>
    group.map((entry) => {
      if (entry.kind === 'link') return `${entry.label} ${entry.newTab ? '↗' : '→'} ${entry.href}`;
      return entry.danger ? `${entry.label} !` : entry.label;
    }),
  );

describe('messageMenuGroups() (IMX-6.4)', () => {
  test('a read channel', () => {
    assert({
      given: 'a channel with nothing unread',
      should: 'offer Open, Open in new tab | Favorite, and no Mark as read',
      actual: shapeOf(messageMenuGroups(state())),
      expected: [['Open → /d1/messages/general', 'Open in new tab ↗ /d1/messages/general'], [], ['Favorite'], []],
    });
  });

  test('an unread, favorited channel in the native app', () => {
    assert({
      given: 'a favorited channel with unread posts, in the iOS app',
      should: 'offer Open | Mark as read | Unfavorite, with no new tab',
      actual: shapeOf(messageMenuGroups(state({ unreadCount: 3, isFavorite: true, browserTabs: false }))),
      expected: [['Open → /d1/messages/general'], ['Mark as read'], ['Unfavorite'], []],
    });
  });

  test('a DM with someone the viewer can block', () => {
    assert({
      given: 'an unread DM with Dana',
      should: 'offer Open, new tab | Mark as read | Report Dana, Block Dana (danger), and no Favorite',
      actual: shapeOf(messageMenuGroups(state({ kind: 'dm', name: 'Dana', href: '/dm/c1', unreadCount: 1, canBlock: true }))),
      expected: [['Open → /dm/c1', 'Open in new tab ↗ /dm/c1'], ['Mark as read'], [], ['Report Dana', 'Block Dana !']],
    });
  });

  test('a DM whose other person is gone', () => {
    assert({
      given: 'a DM with no other user to act on',
      should: 'offer no Report or Block',
      actual: shapeOf(messageMenuGroups(state({ kind: 'dm', name: 'Unknown user', href: '/dm/c1', canBlock: false }))).at(3),
      expected: [],
    });
  });
});
