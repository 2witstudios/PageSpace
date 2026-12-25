/**
 * Contract tests for GET/POST /api/ai/global
 *
 * These tests verify the Request → Response contract and boundary obligations.
 * Database operations are mocked at the repository seam.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { GET, POST } from '../route';
import type { SessionAuthResult, AuthError } from '@/lib/auth';

// Mock the repository seam (boundary)
vi.mock('@/lib/repositories/global-conversation-repository', () => ({
  globalConversationRepository: {
    listConversations: vi.fn(),
    listConversationsPaginated: vi.fn(),
    createConversation: vi.fn(),
  },
}));

// Mock auth (boundary)
vi.mock('@/lib/auth', async (importOriginal) => ({
  // The scope predicates stay real: the key-access tests exercise the actual account-level gate.
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn(),
}));

// Mock logging (boundary)
vi.mock('@pagespace/lib/logging/logger-config', () => ({
    loggers: {
    api: {
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
    },
  },

  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({
    auditRequest: vi.fn(),
}));

vi.mock('@/lib/websocket/socket-utils', () => ({
  broadcastGlobalConversationAdded: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@pagespace/lib/ai/global-channel-id', () => ({
  globalChannelId: vi.fn((userId: string) => `user:${userId}:global`),
}));

vi.mock('@/lib/websocket/broadcast-triggered-by', () => ({
  resolveTriggeredBy: vi.fn().mockResolvedValue({ userId: 'user_123', displayName: 'Test User', browserSessionId: '' }),
}));

vi.mock('@/lib/monitoring/conversation-use', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/monitoring/conversation-use')>()),
  countCreated: vi.fn(),
  countNotCreated: vi.fn(),
}));

vi.mock('@/lib/conversations/new-assistant-chat', () => ({ pageForNewAssistantChat: vi.fn(async () => null) }));

import { pageForNewAssistantChat } from '@/lib/conversations/new-assistant-chat';
import { countCreated, countNotCreated } from '@/lib/monitoring/conversation-use';
import { globalConversationRepository } from '@/lib/repositories/global-conversation-repository';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';

// Test fixtures
const mockUserId = 'user_123';

const mockWebAuth = (userId: string): SessionAuthResult => ({
  userId,
  tokenVersion: 0,
  tokenType: 'session',
  sessionId: 'test-session-id',
  role: 'user',
  adminRoleVersion: 0,
});

const mockAuthError = (status = 401): AuthError => ({
  error: NextResponse.json({ error: 'Unauthorized' }, { status }),
});

const mockConversation = (overrides: Partial<{
  id: string;
  userId: string;
  title: string | null;
  type: string;
  contextId: string | null;
  lastMessageAt: Date;
  createdAt: Date;
  updatedAt: Date;
  isActive: boolean;
}> = {}) => ({
  id: overrides.id ?? 'conv_123',
  userId: overrides.userId ?? mockUserId,
  title: overrides.title ?? 'Test Conversation',
  type: overrides.type ?? 'global',
  contextId: overrides.contextId ?? null,
  lastMessageAt: overrides.lastMessageAt ?? new Date(),
  createdAt: overrides.createdAt ?? new Date(),
  updatedAt: overrides.updatedAt ?? new Date(),
  isActive: overrides.isActive ?? true,
});

const createGetRequest = () =>
  new Request('https://example.com/api/ai/global', { method: 'GET' });

const createPostRequest = (body: Record<string, unknown>) =>
  new Request('https://example.com/api/ai/global', {
    method: 'POST',
    body: JSON.stringify(body),
  });

describe('GET /api/ai/global', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Default: authenticated user
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);

    // Default: empty conversations
    vi.mocked(globalConversationRepository.listConversations).mockResolvedValue([]);
  });

  describe('authentication', () => {
    it('should return 401 when not authenticated', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = createGetRequest();

      const response = await GET(request);

      expect(response.status).toBe(401);
    });
  });

  describe('key access (SDK / CLI / MCP read path)', () => {
    const mcpAuth = (allowedDriveIds: string[]) => ({
      tokenType: 'mcp' as const, userId: mockUserId, role: 'user' as const, tokenVersion: 0, adminRoleVersion: 0, tokenId: 'tok_1', allowedDriveIds,
    });

    it('admits an MCP key alongside a session', async () => {
      await GET(createGetRequest());

      const options = vi.mocked(authenticateRequestWithOptions).mock.calls[0][1];
      expect(options.allow).toEqual(expect.arrayContaining(['session', 'mcp']));
    });

    it('given an all-drives key, lists the key owner\'s conversations', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mcpAuth([]));
      vi.mocked(globalConversationRepository.listConversationsPaginated).mockResolvedValue({ conversations: [], pagination: { hasMore: false, nextCursor: null, limit: 20 } });

      const response = await GET(createGetRequest());

      expect(response.status).toBe(200);
      expect(globalConversationRepository.listConversationsPaginated).toHaveBeenCalledWith(mockUserId, expect.anything());
    });

    it('given a key, serves the paginated shape even without ?paginated=true', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mcpAuth([]));
      const page = { conversations: [], pagination: { hasMore: false, nextCursor: null, limit: 20 } };
      vi.mocked(globalConversationRepository.listConversationsPaginated).mockResolvedValue(page);

      const response = await GET(createGetRequest());

      expect(await response.json()).toEqual(page);
      expect(globalConversationRepository.listConversations).not.toHaveBeenCalled();
    });

    it('given a drive-scoped key, refuses with 403 and reads nothing', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mcpAuth(['drive_1']));

      const response = await GET(createGetRequest());

      expect(response.status).toBe(403);
      expect(globalConversationRepository.listConversations).not.toHaveBeenCalled();
    });
  });

  describe('successful retrieval', () => {
    it('should return conversations for authenticated user', async () => {
      const conversations = [
        mockConversation({ id: 'conv_1', title: 'First' }),
        mockConversation({ id: 'conv_2', title: 'Second' }),
      ];
      vi.mocked(globalConversationRepository.listConversations).mockResolvedValue(conversations);

      const request = createGetRequest();

      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(Array.isArray(body)).toBe(true);
      expect(body.length).toBe(2);
    });

    it('should return empty array when no conversations exist', async () => {
      vi.mocked(globalConversationRepository.listConversations).mockResolvedValue([]);

      const request = createGetRequest();

      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual([]);
    });

    it('should call repository with userId', async () => {
      const request = createGetRequest();

      await GET(request);

      expect(globalConversationRepository.listConversations).toHaveBeenCalledWith(mockUserId);
    });
  });

  describe('error handling', () => {
    it('should return 500 when repository throws', async () => {
      vi.mocked(globalConversationRepository.listConversations).mockRejectedValue(
        new Error('Database error')
      );

      const request = createGetRequest();

      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to fetch conversations');
      const fetchErrorArgs = vi.mocked(loggers.api.error).mock.calls[0];
      expect(fetchErrorArgs[0]).toBe('Error fetching conversations:');
      expect(fetchErrorArgs[1]).toBeInstanceOf(Error);
      expect((fetchErrorArgs[1] as Error).message).toBe('Database error');
    });
  });
});

describe('POST /api/ai/global', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Default: authenticated user
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);

    // Default: successful creation
    vi.mocked(globalConversationRepository.createConversation).mockResolvedValue(
      mockConversation()
    );
  });

  describe('authentication', () => {
    it('should return 401 when not authenticated', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = createPostRequest({ title: 'New conversation' });

      const response = await POST(request);

      expect(response.status).toBe(401);
    });
  });

  describe('successful creation', () => {
    it('should create a new conversation and return it', async () => {
      const newConversation = mockConversation({
        id: 'conv_new',
        title: 'My new conversation',
      });
      vi.mocked(globalConversationRepository.createConversation).mockResolvedValue(newConversation);

      const request = createPostRequest({ title: 'My new conversation' });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.id).toBe('conv_new');
      expect(body.title).toBe('My new conversation');
    });

    it('should create conversation without title', async () => {
      const newConversation = {
        ...mockConversation(),
        title: null,
      };
      vi.mocked(globalConversationRepository.createConversation).mockResolvedValue(newConversation);

      const request = createPostRequest({});

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.title).toBeNull();
    });

    it('puts the chat on no page unless a new chat belongs on one, whatever a tab sends as its type', async () => {
      await POST(createPostRequest({ title: 'Test', type: 'global' }));
      vi.mocked(pageForNewAssistantChat).mockResolvedValueOnce('imago_page');
      await POST(createPostRequest({ title: 'Test', type: 'global' }));

      expect(vi.mocked(globalConversationRepository.createConversation).mock.calls).toEqual([
        [mockUserId, { title: 'Test', type: 'global' }],
        [mockUserId, { title: 'Test', type: 'page', contextId: 'imago_page' }],
      ]);
    });

    it.each([{ type: 'page' }, { type: 'page', contextId: 'page_123' }, { contextId: 'page_123' }, { type: null }])('refuses %j', async (body) => {
      expect((await POST(createPostRequest(body))).status).toBe(400);
      expect(globalConversationRepository.createConversation).not.toHaveBeenCalled();
    });
  });

  describe('counting', () => {
    const post = () => POST(createPostRequest({ title: 'New conversation' }));
    const created = (type: string) =>
      vi.mocked(globalConversationRepository.createConversation).mockResolvedValue({ ...mockConversation(), type });

    it('should count a new assistant conversation once', async () => {
      created('global');
      await post();
      expect(countCreated).toHaveBeenCalledTimes(1);
      expect(countCreated).toHaveBeenCalledWith('conversation-route', expect.any(Object));
      expect(countNotCreated).not.toHaveBeenCalled();
    });

    it('should not count another type of conversation as an assistant one', async () => {
      created('page');
      await post();
      expect(countCreated).not.toHaveBeenCalled();
    });

    it('should count one that could not be made', async () => {
      vi.mocked(globalConversationRepository.createConversation).mockRejectedValue(new Error('Database error'));
      await post();
      expect(countNotCreated).toHaveBeenCalledTimes(1);
      expect(countNotCreated).toHaveBeenCalledWith('conversation-route', expect.any(Object));
      expect(countCreated).not.toHaveBeenCalled();
    });

    it('should not count one on a page that could not be made', async () => {
      vi.mocked(pageForNewAssistantChat).mockResolvedValueOnce('imago_page');
      vi.mocked(globalConversationRepository.createConversation).mockRejectedValue(new Error('Database error'));
      await post();
      expect(countNotCreated).not.toHaveBeenCalled();
    });
  });

  describe('error handling', () => {
    it('should return 500 when repository throws', async () => {
      vi.mocked(globalConversationRepository.createConversation).mockRejectedValue(
        new Error('Database error')
      );

      const request = createPostRequest({ title: 'New conversation' });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to create conversation');
      const createErrorArgs = vi.mocked(loggers.api.error).mock.calls[0];
      expect(createErrorArgs[0]).toBe('Error creating conversation:');
      expect(createErrorArgs[1]).toBeInstanceOf(Error);
      expect((createErrorArgs[1] as Error).message).toBe('Database error');
    });
  });
});
