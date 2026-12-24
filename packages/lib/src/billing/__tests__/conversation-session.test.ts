import { describe, expect, it, vi } from 'vitest';
import { conversationPageId, conversationSession } from '../conversation-session';

const place = (type: string, contextId: string | null, agentPageId: string | null = null) => ({ type, contextId, agentPageId });

describe('conversationPageId', () => {
  it('names a page chat’s page and an API chat’s agent, and no page for any other', () => {
    expect(conversationPageId(place('page', 'page-1', 'other'))).toBe('page-1');
    expect(conversationPageId(place('client', 'drive-1', 'agent-1'))).toBe('agent-1');
    expect(conversationPageId(place('client', 'drive-1'))).toBeNull();
    expect(conversationPageId(place('drive', 'drive-1', 'agent-1'))).toBeNull();
    expect(conversationPageId(place('global', null))).toBeNull();
  });
});

describe('conversationSession', () => {
  it.each([
    ['a drive chat', place('drive', 'drive-1'), { kind: 'drive', driveId: 'drive-1' }],
    ['a page chat', place('page', 'page-1'), { kind: 'drive', driveId: 'drive of page-1' }],
    ['an API chat', place('client', 'drive-1', 'agent-1'), { kind: 'drive', driveId: 'drive of agent-1' }],
    ['an API chat with no agent', place('client', 'drive-1'), { kind: 'none' }],
    ['a global chat', place('global', null), { kind: 'none' }],
  ])('places %s', async (_label, conversation, expected) => {
    expect(await conversationSession(conversation, async (pageId) => `drive of ${pageId}`)).toEqual(expected);
  });

  it('says when the page cannot be read, rather than that there is no drive', async () => {
    expect(await conversationSession(place('client', 'drive-1', 'agent-1'), async () => undefined)).toEqual({ kind: 'unreadable' });
    await expect(conversationSession(place('page', 'page-1'), vi.fn().mockRejectedValue(new Error('db down')))).rejects.toThrow('db down');
  });
});
