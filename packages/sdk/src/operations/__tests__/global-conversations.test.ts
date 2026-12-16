import { describe, expect, it } from 'vitest';
import { buildRequest } from '../../transport/build-request.js';
import { parseResponse } from '../../transport/parse-response.js';
import { listGlobalConversations, readGlobalConversation } from '../global-conversations.js';

const config = { baseUrl: 'https://pagespace.ai' };

describe('globalConversations.list — request shape', () => {
  it('targets the global list route with no params by default', () => {
    const request = buildRequest(listGlobalConversations, {}, config);
    expect(request.method).toBe('GET');
    expect(request.url).toBe('https://pagespace.ai/api/ai/global');
  });

  it('passes limit and the opaque cursor through as query params', () => {
    expect(buildRequest(listGlobalConversations, { limit: 100, cursor: 'abc' }, config).url).toBe(
      'https://pagespace.ai/api/ai/global?cursor=abc&limit=100',
    );
  });

  it("rejects a limit above the route's 100 cap", () => {
    expect(listGlobalConversations.inputSchema.safeParse({ limit: 101 }).success).toBe(false);
  });

  it('needs an account-level credential', () => {
    expect(listGlobalConversations.requiredScope).toBe('account');
  });
});

describe('globalConversations.list — response contract (route truth: api/ai/global/route.ts, paginated)', () => {
  it('parses a page of conversations', () => {
    const fixture = {
      conversations: [
        { id: 'c1', title: null, type: 'global', contextId: null, lastMessageAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' },
      ],
      pagination: { hasMore: true, nextCursor: 'next', limit: 20 },
    };
    expect(parseResponse(listGlobalConversations, 200, new Headers(), JSON.stringify(fixture))).toEqual(fixture);
  });
});

describe('globalConversations.read', () => {
  it('interpolates :conversationId and sends pagination as query params', () => {
    const request = buildRequest(readGlobalConversation, { conversationId: 'c1', limit: 200, cursor: 'm9', direction: 'before' }, config);
    expect(request.url).toBe('https://pagespace.ai/api/ai/global/c1/messages?cursor=m9&direction=before&limit=200');
  });

  it('parses messages with tool parts', () => {
    const fixture = {
      messages: [
        { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: '2026-01-01T00:00:00.000Z' },
        {
          id: 'm2', role: 'assistant', createdAt: '2026-01-01T00:00:01.000Z',
          parts: [{ type: 'tool-list_pages', toolCallId: 't1', toolName: 'list_pages', input: {}, state: 'output-error', errorText: 'nope' }],
        },
      ],
      conversationId: 'c1',
      pagination: { hasMore: false, nextCursor: null, prevCursor: 'm2', limit: 50, direction: 'before' },
    };
    const result = parseResponse(readGlobalConversation, 200, new Headers(), JSON.stringify(fixture));
    expect(result).toEqual(fixture);
  });

  it('needs an account-level credential', () => {
    expect(readGlobalConversation.requiredScope).toBe('account');
  });
});
