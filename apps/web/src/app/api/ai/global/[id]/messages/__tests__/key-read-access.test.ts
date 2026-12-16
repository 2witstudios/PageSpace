/**
 * GET /api/ai/global/[id]/messages from a key: the SDK/CLI/MCP read path for
 * global-assistant transcripts. An account-level key reads its owner's
 * transcript; a drive-scoped key is refused before any row is read.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const selectCalls: unknown[] = [];
const conversationRow = { id: 'conv-1', userId: 'user-1', type: 'global', contextId: null, isActive: true, isShared: false, rev: 3 };
const messageRows = [
  { id: 'm1', conversationId: 'conv-1', userId: 'user-1', role: 'user', content: 'hi', toolCalls: null, toolResults: null, createdAt: new Date('2026-01-01'), isActive: true, editedAt: null, status: 'complete' },
];

vi.mock('@pagespace/db/db', () => ({
  db: {
    select: vi.fn(() => {
      selectCalls.push(1);
      return {
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            then: <T>(resolve: (v: unknown[]) => T) => Promise.resolve([conversationRow]).then(resolve),
            orderBy: vi.fn(() => ({ limit: vi.fn().mockResolvedValue(messageRows) })),
          })),
        })),
      };
    }),
  },
}));
vi.mock('@pagespace/db/operators', () => ({ eq: vi.fn(), and: vi.fn(), desc: vi.fn(), ne: vi.fn(), sql: vi.fn() }));
vi.mock('@pagespace/db/schema/conversations', () => ({ conversations: {}, messages: {} }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  // The scope predicates stay real: these tests exercise the actual account-level gate.
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn(() => false),
}));
vi.mock('@/lib/auth/request-actor', () => ({ actorFromAuth: vi.fn(() => ({})), deniedResponse: vi.fn((_a, _c, r) => r) }));
vi.mock('@pagespace/lib/permissions/conversation-access', () => ({ canAccessConversation: vi.fn().mockResolvedValue(true) }));
vi.mock('@/lib/ai/core/message-utils', () => ({
  convertGlobalAssistantMessageToUIMessage: vi.fn(async (m: { id: string; role: string; content: string }) => ({ id: m.id, role: m.role, parts: [{ type: 'text', text: m.content }] })),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { api: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } } }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@/lib/utils/query-params', () => ({ parseBoundedIntParam: vi.fn(() => 50) }));
vi.mock('@/lib/ai/chat-pipeline/handle-chat-turn', () => ({ handleChatTurn: vi.fn() }));

import { GET } from '../route';
import { authenticateRequestWithOptions } from '@/lib/auth';

const mcpAuth = (allowedDriveIds: string[]) => ({
  tokenType: 'mcp' as const, userId: 'user-1', role: 'user' as const, tokenVersion: 0, adminRoleVersion: 0, tokenId: 'tok', allowedDriveIds,
});
const call = () => GET(new Request('https://example.com/api/ai/global/conv-1/messages'), { params: Promise.resolve({ id: 'conv-1' }) });

describe('GET /api/ai/global/[id]/messages — key access', () => {
  beforeEach(() => {
    selectCalls.length = 0;
    vi.mocked(authenticateRequestWithOptions).mockReset();
  });

  it('admits an MCP key', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mcpAuth([]));
    await call();

    expect(vi.mocked(authenticateRequestWithOptions).mock.calls[0][1].allow).toEqual(expect.arrayContaining(['session', 'mcp']));
  });

  it('given an all-drives key, returns the transcript as parts', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mcpAuth([]));

    const response = await call();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.conversationId).toBe('conv-1');
    expect(body.messages).toEqual([{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }]);
  });

  it('given a drive-scoped key, refuses with 403 before reading any row', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mcpAuth(['drive-1']));

    const response = await call();

    expect(response.status).toBe(403);
    expect(selectCalls).toHaveLength(0);
  });
});
