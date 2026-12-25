import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import {
  formatTypeLabel,
  groupForBell,
  groupForPage,
  notificationDestination,
  type StoredNotification,
} from './notification-groups';

const NOW = new Date(2026, 9, 12, 15, 0, 0);
const at = (daysAgo: number, hour = 12): Date => new Date(2026, 9, 12 - daysAgo, hour, 0, 0);

const note = (id: string, type: string, createdAt: Date, extra: Partial<StoredNotification> = {}): StoredNotification => ({
  id,
  userId: 'u1',
  type,
  title: id,
  message: '',
  isRead: false,
  createdAt,
  metadata: {},
  ...extra,
});

const labels = (groups: ReturnType<typeof groupForBell>) => groups.map(([label]) => label);
const ids = (groups: ReturnType<typeof groupForBell>) => groups.map(([, items]) => items.map((item) => item.id));

describe('groupForBell()', () => {
  test('Today, Yesterday and Older, with empty groups dropped', () => {
    const groups = groupForBell(
      [note('a', 'MENTION', at(0)), note('b', 'TASK_ASSIGNED', at(1)), note('c', 'PAGE_SHARED', at(6))],
      NOW,
    );
    assert({
      given: 'a notification from today, one from yesterday and one from last week',
      should: 'group them Today, Yesterday and Older',
      actual: [labels(groups), ids(groups)],
      expected: [
        ['Today', 'Yesterday', 'Older'],
        [['a'], ['b'], ['c']],
      ],
    });
  });

  test('no empty groups', () => {
    assert({
      given: 'only notifications from today',
      should: 'return only the Today group',
      actual: labels(groupForBell([note('a', 'MENTION', at(0))], NOW)),
      expected: ['Today'],
    });
  });
});

describe('groupForPage()', () => {
  test('Today through Older, by age', () => {
    const groups = groupForPage(
      [note('a', 'MENTION', at(0)), note('b', 'MENTION', at(1)), note('c', 'MENTION', at(4)), note('d', 'MENTION', at(15)), note('e', 'MENTION', at(90))],
      NOW,
    );
    assert({
      given: 'notifications from today, yesterday, four days ago, two weeks ago and three months ago',
      should: 'group them Today, Yesterday, This Week, This Month and Older',
      actual: labels(groups),
      expected: ['Today', 'Yesterday', 'This Week', 'This Month', 'Older'],
    });
  });
});

describe('formatTypeLabel()', () => {
  test('reads the type as the chips do', () => {
    assert({
      given: 'CONNECTION_REQUEST',
      should: 'read connection request in lower case',
      actual: formatTypeLabel('CONNECTION_REQUEST'),
      expected: 'connection request',
    });
  });
});

const route = (href: string) => ({ kind: 'route', href });

describe('notificationDestination()', () => {
  test('opens each row in imago’s own routes', () => {
    assert({
      given: 'a direct message, a mention on a page, and a drive-only notification',
      should: 'open /dm, /p and the drive, never classic’s /dashboard',
      actual: [
        notificationDestination(note('a', 'NEW_DIRECT_MESSAGE', NOW, { metadata: { conversationId: 'c1' } })),
        notificationDestination(note('b', 'MENTION', NOW, { pageId: 'p1', driveId: 'd1' })),
        notificationDestination(note('c', 'DRIVE_JOINED', NOW, { drive: { id: 'd2', slug: 's', name: 'Ops' } })),
        notificationDestination(note('e', 'PAGE_SHARED', NOW)),
      ],
      expected: [route('/dm/c1'), route('/p/p1'), route('/d2'), null],
    });
  });

  test('SLP-2.1 opens an agent message on its agent, in that conversation, at the message', () => {
    assert({
      given: "an agent's own message (page agent) and a Global Assistant one (no agent page)",
      should: 'open /p/<agent> with the conversation and message, or /c/<conversation> at the message for a Global Assistant one',
      actual: [
        notificationDestination(note('a', 'AGENT_MESSAGE', NOW, { pageId: 'agent-1', driveId: 'd1', metadata: { agentPageId: 'agent-1', conversationId: 'c9', messageId: 'm9', agentName: 'Imago' } })),
        notificationDestination(note('b', 'AGENT_MESSAGE', NOW, { metadata: { agentPageId: null, conversationId: 'c8', messageId: 'm8', agentName: 'Global Assistant' } })),
      ],
      expected: [route('/p/agent-1?conversationId=c9&messageId=m9'), route('/c/c8?messageId=m8')],
    });
  });

  test('notices about one screen open that screen', () => {
    const cases: ReadonlyArray<readonly [StoredNotification, unknown]> = [
      [note('a', 'EMAIL_VERIFICATION_REQUIRED', NOW), route('/account/account')],
      [note('b', 'TOS_PRIVACY_UPDATED', NOW, { metadata: { documentType: 'tos', documentUrl: '/terms' } }), { kind: 'page', href: '/terms' }],
      [note('c', 'WALLET_CAP_ALERT', NOW, { driveId: 'd1', metadata: { walletId: 'w1' } }), route('/d1/settings/wallet')],
      [note('d', 'WALLET_DEBT', NOW), route('/account/wallets')],
      [note('e', 'AUTOMATION_SKIPPED', NOW, { driveId: 'd1' }), route('/d1/workflows/view')],
      [note('g', 'PAGE_SHARED', NOW, { pageId: 'p1', driveId: 'd1' }), route('/p/p1')],
      [note('h', 'PERMISSION_UPDATED', NOW, { pageId: 'p1', driveId: 'd1' }), route('/p/p1')],
      [note('f', 'CONNECTION_REQUEST', NOW, { metadata: { connectionId: 'c1' } }), route('/account/connections')],
    ];
    assert({
      given: 'a verify-email, an updated-terms, a drive wallet, a personal wallet, a skipped-automation, a shared page, a changed permission and a connection notice',
      should: 'open the account, the document, that wallet, the drive’s workflows, the page and Connections, not just the drive',
      actual: cases.map(([notification]) => notificationDestination(notification)),
      expected: cases.map(([, expected]) => expected),
    });
  });
});
