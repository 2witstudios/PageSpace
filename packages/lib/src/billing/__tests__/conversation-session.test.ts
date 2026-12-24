import { describe, expect, it } from 'vitest';
import { conversationPageId } from '../conversation-session';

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
