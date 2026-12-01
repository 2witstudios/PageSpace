import { describe, it, expect } from 'vitest';
import {
  WAKEUP_LIMITS,
  decideBinding,
  decideFireTime,
  decidePendingCap,
  decidePrompt,
  decideWatchExpiry,
  decideWatchFireWindow,
  decideWatchTarget,
  formatOwnerLocalTime,
  type BoundConversation,
} from '../wakeup-policy';

const NOW = new Date('2026-11-30T14:02:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

const pageConversation = (over: Partial<BoundConversation> = {}): BoundConversation => ({
  id: 'conv-1',
  userId: 'user-1',
  isActive: true,
  type: 'page',
  agentPageId: 'agent-1',
  ...over,
});

describe('decideBinding', () => {
  it('given the turn\'s own conversation, should bind the conversation and agent from context', () => {
    const decision = decideBinding({
      userId: 'user-1',
      agentPageId: 'agent-1',
      conversationId: 'conv-1',
      conversation: pageConversation(),
    });
    expect(decision).toEqual({ ok: true, value: { userId: 'user-1', agentPageId: 'agent-1', conversationId: 'conv-1' } });
  });

  it('given no conversation in context, should refuse readably', () => {
    const decision = decideBinding({ userId: 'user-1', agentPageId: 'agent-1', conversationId: undefined, conversation: null });
    expect(decision).toEqual({ ok: false, refusal: expect.stringContaining('not running in a saved conversation') });
  });

  it('given a conversation the turn\'s user does not own, should refuse readably', () => {
    const decision = decideBinding({
      userId: 'user-2',
      agentPageId: 'agent-1',
      conversationId: 'conv-1',
      conversation: pageConversation(),
    });
    expect(decision).toEqual({ ok: false, refusal: expect.stringContaining('belongs to another person') });
  });

  it('given a deleted conversation, should refuse', () => {
    const decision = decideBinding({
      userId: 'user-1',
      agentPageId: 'agent-1',
      conversationId: 'conv-1',
      conversation: pageConversation({ isActive: false }),
    });
    expect(decision.ok).toBe(false);
  });

  it('given a conversation of another agent, should refuse', () => {
    const decision = decideBinding({
      userId: 'user-1',
      agentPageId: 'agent-2',
      conversationId: 'conv-1',
      conversation: pageConversation(),
    });
    expect(decision).toEqual({ ok: false, refusal: expect.stringContaining('different agent') });
  });

  it('given a global-assistant turn in its own global conversation, should bind with no agent page', () => {
    const decision = decideBinding({
      userId: 'user-1',
      agentPageId: null,
      conversationId: 'conv-g',
      conversation: pageConversation({ id: 'conv-g', type: 'global', agentPageId: null }),
    });
    expect(decision).toEqual({ ok: true, value: { userId: 'user-1', agentPageId: null, conversationId: 'conv-g' } });
  });
});

describe('decidePendingCap', () => {
  it('given 19 pending, should allow a 20th', () => {
    expect(decidePendingCap(19).ok).toBe(true);
  });

  it('given 20 pending, should refuse with the limit and how to free one', () => {
    expect(decidePendingCap(20)).toEqual({
      ok: false,
      refusal: expect.stringMatching(/20 pending.*limit is 20.*cancel_wakeup/),
    });
  });
});

describe('decidePrompt', () => {
  it('given whitespace, should refuse', () => {
    expect(decidePrompt('   ').ok).toBe(false);
  });

  it('given a prompt, should trim it', () => {
    expect(decidePrompt('  check the deploy  ')).toEqual({ ok: true, value: 'check the deploy' });
  });

  it('given a prompt over the limit, should refuse', () => {
    expect(decidePrompt('x'.repeat(WAKEUP_LIMITS.maxPromptLength + 1)).ok).toBe(false);
  });
});

describe('decideFireTime', () => {
  it('given delaySeconds, should fire that far from now and expire a day after', () => {
    const decision = decideFireTime({ delaySeconds: 120, now: NOW });
    expect(decision).toEqual({
      ok: true,
      value: { fireAt: new Date(NOW.getTime() + 120_000), expiresAt: new Date(NOW.getTime() + 120_000 + DAY) },
    });
  });

  it('given a delay under 60s, should refuse readably', () => {
    expect(decideFireTime({ delaySeconds: 59, now: NOW })).toEqual({
      ok: false,
      refusal: expect.stringContaining('at least 60 seconds'),
    });
  });

  it('given a delay of exactly 60s, should accept', () => {
    expect(decideFireTime({ delaySeconds: 60, now: NOW }).ok).toBe(true);
  });

  it('given a horizon beyond 90 days, should refuse readably', () => {
    expect(decideFireTime({ delaySeconds: 90 * 86400 + 1, now: NOW })).toEqual({
      ok: false,
      refusal: expect.stringContaining('at most 90 days'),
    });
  });

  it('given exactly 90 days, should accept', () => {
    expect(decideFireTime({ delaySeconds: 90 * 86400, now: NOW }).ok).toBe(true);
  });

  it('given both delaySeconds and at, should refuse', () => {
    expect(decideFireTime({ delaySeconds: 120, at: '2026-12-01T09:00:00Z', now: NOW }).ok).toBe(false);
  });

  it('given neither, should refuse', () => {
    expect(decideFireTime({ now: NOW }).ok).toBe(false);
  });

  it('given a naive at, should read it in the owner\'s timezone', () => {
    const decision = decideFireTime({ at: '2026-12-03T09:00:00', now: NOW, timezone: 'America/New_York' });
    expect(decision.ok && decision.value.fireAt.toISOString()).toBe('2026-12-03T14:00:00.000Z');
  });

  it('given an at in the past, should refuse', () => {
    expect(decideFireTime({ at: '2026-11-30T13:00:00Z', now: NOW })).toEqual({
      ok: false,
      refusal: expect.stringContaining('in the past'),
    });
  });

  it('given an at beyond 90 days, should refuse', () => {
    expect(decideFireTime({ at: '2027-06-30T13:00:00Z', now: NOW }).ok).toBe(false);
  });
});

describe('decideWatchTarget', () => {
  it('given page ids, should de-duplicate them', () => {
    expect(decideWatchTarget({ pageIds: ['a', 'a', 'b'] })).toEqual({
      ok: true,
      value: { family: 'pages', ids: ['a', 'b'], operations: null },
    });
  });

  it('given two target families, should refuse', () => {
    expect(decideWatchTarget({ pageIds: ['a'], taskListId: 't' }).ok).toBe(false);
  });

  it('given no target, should refuse', () => {
    expect(decideWatchTarget({}).ok).toBe(false);
  });

  it('given a task list, should target it', () => {
    expect(decideWatchTarget({ taskListId: 't1', operations: ['update'] })).toEqual({
      ok: true,
      value: { family: 'taskList', ids: ['t1'], operations: ['update'] },
    });
  });

  it('given an unknown operation, should refuse and list the watchable ones', () => {
    expect(decideWatchTarget({ folderIds: ['f'], operations: ['explode'] })).toEqual({
      ok: false,
      refusal: expect.stringContaining('Watchable operations'),
    });
  });
});

describe('decideWatchExpiry', () => {
  it('given nothing, should default to 7 days', () => {
    expect(decideWatchExpiry(undefined, NOW)).toEqual({ ok: true, value: new Date(NOW.getTime() + 7 * DAY) });
  });

  it('given "3d", should expire in 3 days', () => {
    expect(decideWatchExpiry('3d', NOW)).toEqual({ ok: true, value: new Date(NOW.getTime() + 3 * DAY) });
  });

  it('given seconds, should accept them', () => {
    expect(decideWatchExpiry(3600, NOW)).toEqual({ ok: true, value: new Date(NOW.getTime() + 3600_000) });
  });

  it('given more than 90 days, should refuse', () => {
    expect(decideWatchExpiry('91d', NOW)).toEqual({ ok: false, refusal: expect.stringContaining('at most 90 days') });
  });

  it('given exactly 90 days, should accept', () => {
    expect(decideWatchExpiry('90d', NOW).ok).toBe(true);
  });

  it('given garbage, should refuse readably', () => {
    expect(decideWatchExpiry('soon', NOW).ok).toBe(false);
  });
});

describe('decideWatchFireWindow', () => {
  it('given no window, should open one', () => {
    expect(decideWatchFireWindow({ now: NOW, windowStartedAt: null, windowFireCount: 0 })).toEqual({
      allowed: true,
      windowStartedAt: NOW,
      windowFireCount: 1,
    });
  });

  it('given 23 fires in the window, should allow the 24th', () => {
    const start = new Date(NOW.getTime() - 3600_000);
    expect(decideWatchFireWindow({ now: NOW, windowStartedAt: start, windowFireCount: 23 })).toEqual({
      allowed: true,
      windowStartedAt: start,
      windowFireCount: 24,
    });
  });

  it('given 24 fires in the window, should hold until the window ends', () => {
    const start = new Date(NOW.getTime() - 3600_000);
    expect(decideWatchFireWindow({ now: NOW, windowStartedAt: start, windowFireCount: 24 })).toEqual({
      allowed: false,
      retryAt: new Date(start.getTime() + DAY),
    });
  });

  it('given a window older than a day, should open a new one', () => {
    const start = new Date(NOW.getTime() - DAY - 1);
    expect(decideWatchFireWindow({ now: NOW, windowStartedAt: start, windowFireCount: 24 })).toEqual({
      allowed: true,
      windowStartedAt: NOW,
      windowFireCount: 1,
    });
  });
});

describe('formatOwnerLocalTime', () => {
  it('given a timezone, should render the owner\'s wall clock with the zone', () => {
    expect(formatOwnerLocalTime(NOW, 'America/New_York')).toBe('Mon, 30 Nov 2026, 09:02 (America/New_York)');
  });

  it('given no timezone, should render UTC and say so', () => {
    expect(formatOwnerLocalTime(NOW, null)).toBe('Mon, 30 Nov 2026, 14:02 (UTC)');
  });
});
