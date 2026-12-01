import { describe, it, expect } from 'vitest';
import { FileText } from 'lucide-react';
import { resolveDestination, type StoredNotification } from '../resolve-destination';
import { isToastEligible } from '../toast-eligible-types';
import { NOTIFICATION_TYPE_LABELS } from '../unsubscribe-copy';
import { resolvePushDestination } from '../resolve-push-destination';
import { getNotificationIcon } from '@/components/notifications/notificationIcons';

const base = { id: 'n1', userId: 'u-1', isRead: false, createdAt: new Date('2026-11-30T09:00:00Z'), title: 'Imago: Draft ready', message: 'Done.' } as const;
const agentMessage = (over: Partial<StoredNotification> = {}): StoredNotification => ({
  ...base,
  type: 'AGENT_MESSAGE',
  pageId: 'agent-1',
  driveId: 'drive-1',
  metadata: { agentPageId: 'agent-1', conversationId: 'conv-1', messageId: 'msg-1', agentName: 'Imago', driveId: 'drive-1' },
  ...over,
}) as StoredNotification;

describe('AGENT_MESSAGE in the web notification surfaces (SLP-2.1)', () => {
  it('given a page agent message, the bell, toast and desktop notification open the agent conversation at the message', () => {
    expect(resolveDestination(agentMessage())).toBe('/dashboard/drive-1/agent-1?conversationId=conv-1&messageId=msg-1');
  });

  it('given a Global Assistant message (no agent page), opens the dashboard assistant on that conversation', () => {
    expect(resolveDestination(agentMessage({ pageId: null, driveId: null, metadata: { agentPageId: null, conversationId: 'conv-9', messageId: 'msg-9', agentName: 'Global Assistant' } })))
      .toBe('/dashboard?c=conv-9&messageId=msg-9');
  });

  it('given a push tap, opens the same place as the bell', () => {
    expect(resolvePushDestination({ type: 'AGENT_MESSAGE', notificationId: 'n1', pageId: 'agent-1', driveId: 'drive-1', agentPageId: 'agent-1', conversationId: 'conv-1', messageId: 'msg-1' }))
      .toBe('/dashboard/drive-1/agent-1?conversationId=conv-1&messageId=msg-1');
  });

  it('is a high-signal toast: it pops up on "All" and on "Mentions & DMs", never on "Off"', () => {
    expect(isToastEligible('AGENT_MESSAGE', 'all')).toBe(true);
    expect(isToastEligible('AGENT_MESSAGE', 'mentions')).toBe(true);
    expect(isToastEligible('AGENT_MESSAGE', 'off')).toBe(false);
  });

  it('has its own icon', () => {
    expect(getNotificationIcon('AGENT_MESSAGE')).not.toBe(FileText);
  });

  it('has a human label on the unsubscribe pages', () => {
    expect(NOTIFICATION_TYPE_LABELS.AGENT_MESSAGE).toBe('Agent Messages');
  });
});

describe('resolvePushDestination keeps the existing routes', () => {
  it('routes a DM tap to the inbox conversation and an unknown type to the dashboard', () => {
    expect(resolvePushDestination({ type: 'NEW_DIRECT_MESSAGE', conversationId: 'c1' })).toBe('/dashboard/inbox/dm/c1');
    expect(resolvePushDestination({ type: 'SOMETHING_ELSE' })).toBe('/dashboard');
    expect(resolvePushDestination({})).toBeNull();
  });
});
