import { createId } from '@paralleldrive/cuid2';
import { describe, expect, it, vi } from 'vitest';
import type { SeedConversation } from '../binding-loader';
import type { PageChatRefusal } from '@/lib/ai/core/page-chat-access';
import { voiceCallAccess, type VoiceAccessDeps } from '../voice-access';

const row = (over: Partial<SeedConversation>): SeedConversation => ({ userId: 'u1', isShared: false, type: 'page', contextId: 'agent-1', agentPageId: null, isActive: true, ...over });
const api = (over: Partial<SeedConversation> = {}) => row({ type: 'client', contextId: 'drive-1', agentPageId: 'agent-1', ...over });
const deps = (over: Partial<VoiceAccessDeps> = {}): VoiceAccessDeps => ({
  loadConversation: async () => row({}), canAccess: async () => true, loadPage: async () => ({ type: 'AI_CHAT' }),
  chatRefusal: async () => null, ...over,
});
const ask = (over: Partial<VoiceAccessDeps>, request: { conversationId?: string; agentPageId?: string } = { conversationId: 'c1' }) =>
  voiceCallAccess(deps(over), { userId: 'u1', ...request });

const refusing = (code: PageChatRefusal) => async (): Promise<PageChatRefusal> => code;

describe('voiceCallAccess', () => {
  it.each([['a page chat', row({})], ['an API chat', api()]])('lets someone who may write there call, as its agent, in %s', async (_label, conversation) => {
    expect(await ask({ loadConversation: async () => conversation })).toEqual({ ok: true, agentPageId: 'agent-1' });
  });

  it.each([
    ['who may not see the conversation', { canAccess: async () => false }, 'voice_conversation_forbidden'],
    ['a typed message would be refused for not seeing the agent', { chatRefusal: refusing('no_view_permission') }, 'no_view_permission'],
    ['a typed message would be refused for not editing the agent', { chatRefusal: refusing('no_edit_permission') }, 'no_edit_permission'],
    ['once it was deleted', { loadConversation: async () => row({ isActive: false }) }, 'voice_conversation_deleted'],
    ['in an API chat with no agent', { loadConversation: async () => api({ agentPageId: null }) }, 'voice_agent_unavailable'],
    ['in an API chat whose agent is gone', { loadConversation: async () => api(), loadPage: async () => undefined }, 'voice_agent_unavailable'],
  ] as const)('refuses someone %s', async (_label, over, code) => {
    expect(await ask(over)).toMatchObject({ ok: false, code });
  });

  it('does not tell someone who may not see a deleted conversation that it was deleted', async () => {
    expect(await ask({ canAccess: async () => false, loadConversation: async () => row({ isActive: false }) })).toMatchObject({ code: 'voice_conversation_forbidden' });
  });

  it('asks no page of a call in no chat', async () => {
    const chatRefusal = vi.fn(async () => 'no_edit_permission' as const);
    expect(await ask({ chatRefusal }, {})).toEqual({ ok: true, agentPageId: null });
    expect(chatRefusal).not.toHaveBeenCalled();
  });

  it('refuses a call in a chat on no page, stored or not', async () => {
    expect(await ask({ loadConversation: async () => row({ contextId: null }) })).toMatchObject({ ok: false, code: 'voice_agent_unavailable' });
    expect(await ask({ loadConversation: async () => undefined })).toMatchObject({ ok: false, code: 'voice_agent_unavailable' });
  });

  it('asks the page the client names for a thread with no row yet, and never lets it replace the row’s own', async () => {
    const chatRefusal = vi.fn(async () => 'no_edit_permission' as const);
    expect(await ask({ chatRefusal, loadConversation: async () => undefined }, { conversationId: 'c1', agentPageId: 'named' })).toMatchObject({ code: 'no_edit_permission' });
    expect(chatRefusal).toHaveBeenLastCalledWith('named');
    await ask({ chatRefusal }, { conversationId: 'c1', agentPageId: 'named' });
    expect(chatRefusal).toHaveBeenLastCalledWith('agent-1');
  });

  it('names the agent of a chat with no row yet, and that the chat is new', async () => {
    const fresh = { conversationId: createId(), agentPageId: 'agent-1' };
    const noRow = { loadConversation: async () => undefined };
    expect(await ask(noRow, fresh)).toEqual({ ok: true, agentPageId: 'agent-1', isNewChat: true });
    expect(await ask({ ...noRow, loadPage: async () => ({ type: 'DOCUMENT' }) }, fresh)).toMatchObject({ code: 'voice_agent_unavailable' });
    expect(await ask(noRow, { ...fresh, conversationId: 'not an id' })).toMatchObject({ code: 'voice_agent_unavailable' });
    expect(await ask({}, { agentPageId: 'agent-1' })).toMatchObject({ code: 'voice_agent_unavailable' });
  });

  it('says what a typed message is told', async () => {
    expect(await ask({ chatRefusal: async () => 'no_edit_permission' })).toMatchObject({ status: 403, message: 'You do not have permission to send messages in this AI chat' });
  });

  it('starts nothing when a read fails', async () => {
    await expect(ask({ loadConversation: vi.fn().mockRejectedValue(new Error('db down')) })).rejects.toThrow('db down');
  });
});
