import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { resolvePushDestination } from './push-destination';

const route = (href: string) => ({ kind: 'route' as const, href });
const page = (href: string) => ({ kind: 'page' as const, href });

describe('resolvePushDestination() in Imago', () => {
  test('each notification type lands on its Imago screen, not /dashboard', () => {
    const cases: ReadonlyArray<readonly [string, Record<string, unknown>, unknown]> = [
      ['a direct message', { type: 'NEW_DIRECT_MESSAGE', conversationId: 'c 1' }, route('/dm/c%201')],
      ['a direct message with no conversation', { type: 'NEW_DIRECT_MESSAGE' }, route('/dm')],
      ['a mention', { type: 'MENTION', driveId: 'd1', pageId: 'p1' }, route('/p/p1')],
      ['an assigned task', { type: 'TASK_ASSIGNED', driveId: 'd1', taskListPageId: 'list-1', taskId: 't1' }, route('/p/list-1')],
      ['a shared page', { type: 'PAGE_SHARED', driveId: 'd1', pageId: 'p1' }, route('/p/p1')],
      ['a permission change on a drive', { type: 'PERMISSION_UPDATED', driveId: 'd1' }, route('/d1')],
      ['a drive invitation', { type: 'DRIVE_INVITED', driveId: 'd1' }, route('/d1')],
      ['a connection request', { type: 'CONNECTION_REQUEST' }, route('/account/connections')],
      ['an email-verification reminder', { type: 'EMAIL_VERIFICATION_REQUIRED' }, route('/account/account')],
      ['a drive wallet’s cap alert', { type: 'WALLET_CAP_ALERT', driveId: 'd1' }, route('/d1/settings/wallet')],
      ['a personal wallet’s debt', { type: 'WALLET_DEBT' }, route('/account/wallets')],
      ['a skipped automation', { type: 'AUTOMATION_SKIPPED', driveId: 'd1' }, route('/d1/workflows/view')],
      [
        'an agent’s message',
        { type: 'AGENT_MESSAGE', agentPageId: 'agent-1', driveId: 'd1', conversationId: 'c1', messageId: 'm1' },
        route('/p/agent-1?conversationId=c1&messageId=m1'),
      ],
      ['a type Imago has no screen for', { type: 'SOMETHING_NEW' }, route('/')],
    ];
    assert({
      given: 'a tap on each kind of push notification',
      should: 'open the Imago route the bell opens for it (basePath-relative), or Home',
      actual: cases.map(([, data]) => resolvePushDestination(data)),
      expected: cases.map(([, , expected]) => expected),
    });
  });

  test('a Global Assistant message and a legal document', () => {
    assert({
      given: 'a Global Assistant agent message (no agent page) and a terms update naming /terms',
      should: 'open its conversation for the first, and leave Imago only for the document',
      actual: [
        resolvePushDestination({ type: 'AGENT_MESSAGE', conversationId: 'c1' }),
        resolvePushDestination({ type: 'TOS_PRIVACY_UPDATED', documentUrl: '/terms' }),
        resolvePushDestination({ type: 'TOS_PRIVACY_UPDATED' }),
      ],
      expected: [route('/c/c1'), page('/terms'), route('/')],
    });
  });

  test('an off-site document link is not followed', () => {
    assert({
      given: 'terms updates whose documentUrl names another origin, one of them as browsers read a backslash',
      should: 'open Home rather than navigate the app to a URL from a push payload',
      actual: ['https://evil.example/terms', '//evil.example/terms', '/\\evil.example/terms'].map((documentUrl) => resolvePushDestination({ type: 'TOS_PRIVACY_UPDATED', documentUrl })),
      expected: [route('/'), route('/'), route('/')],
    });
  });

  test('no type', () => {
    assert({
      given: 'a push with no type',
      should: 'open nothing',
      actual: resolvePushDestination({}),
      expected: null,
    });
  });
});
