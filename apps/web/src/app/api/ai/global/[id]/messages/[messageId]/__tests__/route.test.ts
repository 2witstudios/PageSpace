/**
 * Contract tests for PATCH/DELETE /api/ai/global/[id]/messages/[messageId]
 *
 * These tests verify the Request → Response contract and boundary obligations.
 * Database operations are mocked at the repository seam.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { PATCH, DELETE } from '../route';
import type { SessionAuthResult, AuthError } from '@/lib/auth';

// Mock the repository seam (boundary)
// The reader cutover (epic "Agent-Session Single Source of Truth", Phase 4 /
// D6, PR 12) folded `chat-message-repository` and the message half of
// `global-conversation-repository` into this module, so the read seam and the
// pure `processMessageContentUpdate` are mocked here alongside the writes.
vi.mock('@/lib/repositories/message-repository', () => ({
  messageRepository: {
    getMessageInConversation: vi.fn(),
    editGlobalMessage: vi.fn().mockResolvedValue(undefined),
    softDeleteGlobalMessage: vi.fn().mockResolvedValue(undefined),
    editPageMessage: vi.fn().mockResolvedValue(undefined),
    softDeletePageMessage: vi.fn().mockResolvedValue(undefined),
  },
  processMessageContentUpdate: vi.fn((existing, newContent) => newContent),
}));

vi.mock('@pagespace/db/db', () => ({ db: { query: { pages: { findFirst: vi.fn(async () => ({ driveId: 'drive_1' })) } } } }));

vi.mock('@/lib/websocket/broadcast-triggered-by', () => ({
  resolveTriggeredBy: vi
    .fn()
    .mockResolvedValue({ userId: 'user_123', displayName: 'Tester', browserSessionId: '' }),
}));

vi.mock('@/lib/repositories/global-conversation-repository', () => ({
  globalConversationRepository: {
    getConversationById: vi.fn(),
  },
}));

// Mock auth (boundary)
vi.mock('@/lib/auth', () => ({
  canPrincipalViewPage: vi.fn(async () => true),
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

// Mock logging mask (boundary)
vi.mock('@/lib/logging/mask', () => ({
  maskIdentifier: vi.fn((id: string) => `***${id.slice(-4)}`),
}));

// Mock activity logger (boundary)
vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({
  getActorInfo: vi.fn(),
  logMessageActivity: vi.fn(),
}));

vi.mock('@/lib/ai/core/compaction/compaction-repository', () => ({
  getState: vi.fn().mockResolvedValue(null),
  invalidate: vi.fn().mockResolvedValue(undefined),
}));

import { getState, invalidate } from '@/lib/ai/core/compaction/compaction-repository';
import { globalConversationRepository } from '@/lib/repositories/global-conversation-repository';
import { messageRepository } from '@/lib/repositories/message-repository';
import { getActorInfo, logMessageActivity } from '@pagespace/lib/monitoring/activity-logger';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';

// Test fixtures
const mockUserId = 'user_123';
const mockConversationId = 'conv_123';
const mockMessageId = 'msg_123';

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
  isActive: boolean;
}> = {}) => ({
  id: overrides.id ?? mockConversationId,
  userId: overrides.userId ?? mockUserId,
  isActive: overrides.isActive ?? true,
  title: 'Test Conversation',
  type: 'global',
  contextId: null,
  lastMessageAt: new Date(),
  createdAt: new Date(),
  updatedAt: new Date(),
});

const mockMessage = (overrides: Partial<{
  id: string;
  conversationId: string;
  content: string;
  role: string;
  isActive: boolean;
  createdAt: Date;
  status: 'streaming' | 'complete' | 'interrupted';
}> = {}) => ({
  id: overrides.id ?? mockMessageId,
  conversationId: overrides.conversationId ?? mockConversationId,
  content: overrides.content ?? 'Hello, AI!',
  role: overrides.role ?? 'user',
  isActive: overrides.isActive ?? true,
  createdAt: overrides.createdAt ?? new Date('2024-01-01T00:00:10Z'),
  status: overrides.status ?? 'complete' as const,
  // Widened to the full `UnifiedMessageRow` by the reader cutover (epic
  // "Agent-Session Single Source of Truth", Phase 4 / D6, PR 12): the global
  // read seam is now `messageRepository.getMessageInConversation`, which
  // returns the same column set as every other unified reader.
  userId: null as string | null,
  messageType: 'standard' as const,
  editedAt: null as Date | null,
  toolCalls: null as unknown,
  toolResults: null as unknown,
  source: null,
});

const createContext = (id: string, messageId: string) => ({
  params: Promise.resolve({ id, messageId }),
});

const createPatchRequest = (id: string, messageId: string, body: Record<string, unknown>) =>
  new Request(`https://example.com/api/ai/global/${id}/messages/${messageId}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });

const createDeleteRequest = (id: string, messageId: string) =>
  new Request(`https://example.com/api/ai/global/${id}/messages/${messageId}`, {
    method: 'DELETE',
  });

describe('PATCH /api/ai/global/[id]/messages/[messageId]', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Default: authenticated user
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);

    // Default: conversation and message exist
    vi.mocked(globalConversationRepository.getConversationById).mockResolvedValue(
      mockConversation()
    );
    vi.mocked(messageRepository.getMessageInConversation).mockResolvedValue(
      mockMessage()
    );

    // Default: update succeeds
    vi.mocked(messageRepository.editGlobalMessage).mockResolvedValue(undefined);

    // Default: actor info for activity logging
    vi.mocked(getActorInfo).mockResolvedValue({
      actorEmail: 'test@example.com',
      actorDisplayName: 'Test User',
    });
  });

  describe('authentication', () => {
    it('should return 401 when not authenticated', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = createPatchRequest(mockConversationId, mockMessageId, { content: 'Updated' });
      const context = createContext(mockConversationId, mockMessageId);

      const response = await PATCH(request, context);

      expect(response.status).toBe(401);
    });
  });

  describe('validation', () => {
    it('should return 400 when content is missing', async () => {
      const request = createPatchRequest(mockConversationId, mockMessageId, {});
      const context = createContext(mockConversationId, mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toContain('Content is required');
    });

    it('should return 400 when content is not a string', async () => {
      const request = createPatchRequest(mockConversationId, mockMessageId, { content: 123 });
      const context = createContext(mockConversationId, mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toContain('must be a string');
    });
  });

  describe('resource not found', () => {
    it('should return 404 when conversation does not exist', async () => {
      vi.mocked(globalConversationRepository.getConversationById).mockResolvedValue(null);

      const request = createPatchRequest(mockConversationId, mockMessageId, { content: 'Updated' });
      const context = createContext(mockConversationId, mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe('Conversation not found');
    });

    it('should return 404 when message does not exist', async () => {
      vi.mocked(messageRepository.getMessageInConversation).mockResolvedValue(null);

      const request = createPatchRequest(mockConversationId, mockMessageId, { content: 'Updated' });
      const context = createContext(mockConversationId, mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe('Message not found');
    });

    it('should return 409 when the message is a still-streaming placeholder', async () => {
      vi.mocked(messageRepository.getMessageInConversation).mockResolvedValue(mockMessage({ status: 'streaming' }));

      const request = createPatchRequest(mockConversationId, mockMessageId, { content: 'Updated' });
      const context = createContext(mockConversationId, mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(409);
      expect(body.error).toMatch(/still generating/i);
      expect(messageRepository.editGlobalMessage).not.toHaveBeenCalled();
    });
  });

  describe('successful update', () => {
    it('should update message content and return success', async () => {
      const request = createPatchRequest(mockConversationId, mockMessageId, { content: 'Updated content' });
      const context = createContext(mockConversationId, mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.message).toBe('Message updated successfully');
    });

    it('should call repository methods with correct arguments', async () => {
      const request = createPatchRequest(mockConversationId, mockMessageId, { content: 'Updated' });
      const context = createContext(mockConversationId, mockMessageId);

      await PATCH(request, context);

      expect(globalConversationRepository.getConversationById).toHaveBeenCalledWith(
        mockUserId,
        mockConversationId
      );
      expect(messageRepository.getMessageInConversation).toHaveBeenCalledWith(
        mockConversationId,
        mockMessageId
      );
      expect(messageRepository.editGlobalMessage).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: mockMessageId, updatedContent: 'Updated' })
      );
    });

    it('should log successful edit', async () => {
      const request = createPatchRequest(mockConversationId, mockMessageId, { content: 'Updated' });
      const context = createContext(mockConversationId, mockMessageId);

      await PATCH(request, context);

      expect(loggers.api.info).toHaveBeenCalledWith(
        'Global Assistant message edited successfully',
        expect.objectContaining({
          messageId: '***_123',
          conversationId: '***_123',
          userId: '***_123',
        })
      );
    });
  });

  describe('error handling', () => {
    it('should return 500 when repository throws', async () => {
      vi.mocked(messageRepository.editGlobalMessage).mockRejectedValue(
        new Error('Database error')
      );

      const request = createPatchRequest(mockConversationId, mockMessageId, { content: 'Updated' });
      const context = createContext(mockConversationId, mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to edit message');
      expect(loggers.api.error).toHaveBeenCalledWith('Error editing Global Assistant message', expect.objectContaining({ message: 'Database error' }));
    });
  });

  describe('activity logging boundary', () => {
    it('should log message_update with null driveId for global conversations', async () => {
      const existingMessage = mockMessage({ content: 'Original content' });
      vi.mocked(messageRepository.getMessageInConversation).mockResolvedValue(existingMessage);

      const request = createPatchRequest(mockConversationId, mockMessageId, { content: 'Updated content' });
      const context = createContext(mockConversationId, mockMessageId);

      await PATCH(request, context);

      expect(logMessageActivity).toHaveBeenCalledWith(
        mockUserId,
        'message_update',
        expect.objectContaining({
          id: mockMessageId,
          pageId: null,
          driveId: null,
          conversationType: 'global',
        }),
        expect.objectContaining({
          actorEmail: 'test@example.com',
        }),
        expect.objectContaining({
          previousContent: 'Original content',
          newContent: 'Updated content',
          aiConversationId: mockConversationId,
        })
      );
    });

    it('should call getActorInfo with userId', async () => {
      const request = createPatchRequest(mockConversationId, mockMessageId, { content: 'Updated' });
      const context = createContext(mockConversationId, mockMessageId);

      await PATCH(request, context);

      expect(getActorInfo).toHaveBeenCalledWith(mockUserId);
    });

    it('should NOT log activity when authentication fails', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = createPatchRequest(mockConversationId, mockMessageId, { content: 'Updated' });
      const context = createContext(mockConversationId, mockMessageId);

      await PATCH(request, context);

      expect(logMessageActivity).not.toHaveBeenCalled();
    });

    it('should NOT log activity when conversation not found', async () => {
      vi.mocked(globalConversationRepository.getConversationById).mockResolvedValue(null);

      const request = createPatchRequest(mockConversationId, mockMessageId, { content: 'Updated' });
      const context = createContext(mockConversationId, mockMessageId);

      await PATCH(request, context);

      expect(logMessageActivity).not.toHaveBeenCalled();
    });

    it('should NOT log activity when message not found', async () => {
      vi.mocked(messageRepository.getMessageInConversation).mockResolvedValue(null);

      const request = createPatchRequest(mockConversationId, mockMessageId, { content: 'Updated' });
      const context = createContext(mockConversationId, mockMessageId);

      await PATCH(request, context);

      expect(logMessageActivity).not.toHaveBeenCalled();
    });
  });
});

describe('DELETE /api/ai/global/[id]/messages/[messageId]', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Default: authenticated user
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);

    // Default: conversation and message exist
    vi.mocked(globalConversationRepository.getConversationById).mockResolvedValue(
      mockConversation()
    );
    vi.mocked(messageRepository.getMessageInConversation).mockResolvedValue(
      mockMessage()
    );

    // Default: delete succeeds
    vi.mocked(messageRepository.softDeleteGlobalMessage).mockResolvedValue(undefined);

    // Default: actor info for activity logging
    vi.mocked(getActorInfo).mockResolvedValue({
      actorEmail: 'test@example.com',
      actorDisplayName: 'Test User',
    });
  });

  describe('authentication', () => {
    it('should return 401 when not authenticated', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = createDeleteRequest(mockConversationId, mockMessageId);
      const context = createContext(mockConversationId, mockMessageId);

      const response = await DELETE(request, context);

      expect(response.status).toBe(401);
    });
  });

  describe('resource not found', () => {
    it('should return 404 when conversation does not exist', async () => {
      vi.mocked(globalConversationRepository.getConversationById).mockResolvedValue(null);

      const request = createDeleteRequest(mockConversationId, mockMessageId);
      const context = createContext(mockConversationId, mockMessageId);

      const response = await DELETE(request, context);
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe('Conversation not found');
    });

    it('should return 404 when message does not exist', async () => {
      vi.mocked(messageRepository.getMessageInConversation).mockResolvedValue(null);

      const request = createDeleteRequest(mockConversationId, mockMessageId);
      const context = createContext(mockConversationId, mockMessageId);

      const response = await DELETE(request, context);
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe('Message not found');
    });

    it('should return 409 when the message is a still-streaming placeholder', async () => {
      vi.mocked(messageRepository.getMessageInConversation).mockResolvedValue(mockMessage({ status: 'streaming' }));

      const request = createDeleteRequest(mockConversationId, mockMessageId);
      const context = createContext(mockConversationId, mockMessageId);

      const response = await DELETE(request, context);
      const body = await response.json();

      expect(response.status).toBe(409);
      expect(body.error).toMatch(/still generating/i);
      expect(messageRepository.softDeleteGlobalMessage).not.toHaveBeenCalled();
    });
  });

  describe('successful deletion', () => {
    it('should soft delete message and return success', async () => {
      const request = createDeleteRequest(mockConversationId, mockMessageId);
      const context = createContext(mockConversationId, mockMessageId);

      const response = await DELETE(request, context);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.message).toBe('Message deleted successfully');
    });

    it('should call softDeleteMessage with messageId', async () => {
      const request = createDeleteRequest(mockConversationId, mockMessageId);
      const context = createContext(mockConversationId, mockMessageId);

      await DELETE(request, context);

      expect(messageRepository.softDeleteGlobalMessage).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: mockMessageId })
      );
    });

    it('should log successful deletion', async () => {
      const request = createDeleteRequest(mockConversationId, mockMessageId);
      const context = createContext(mockConversationId, mockMessageId);

      await DELETE(request, context);

      expect(loggers.api.info).toHaveBeenCalledWith(
        'Global Assistant message deleted successfully',
        expect.objectContaining({
          messageId: '***_123',
          conversationId: '***_123',
          userId: '***_123',
        })
      );
    });
  });

  describe('error handling', () => {
    it('should return 500 when repository throws', async () => {
      vi.mocked(messageRepository.softDeleteGlobalMessage).mockRejectedValue(
        new Error('Database error')
      );

      const request = createDeleteRequest(mockConversationId, mockMessageId);
      const context = createContext(mockConversationId, mockMessageId);

      const response = await DELETE(request, context);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to delete message');
      expect(loggers.api.error).toHaveBeenCalledWith('Error deleting Global Assistant message', expect.objectContaining({ message: 'Database error' }));
    });
  });

  describe('activity logging boundary', () => {
    it('should log message_delete with previous content for global conversations', async () => {
      const existingMessage = mockMessage({ content: 'Content to be deleted' });
      vi.mocked(messageRepository.getMessageInConversation).mockResolvedValue(existingMessage);

      const request = createDeleteRequest(mockConversationId, mockMessageId);
      const context = createContext(mockConversationId, mockMessageId);

      await DELETE(request, context);

      expect(logMessageActivity).toHaveBeenCalledWith(
        mockUserId,
        'message_delete',
        expect.objectContaining({
          id: mockMessageId,
          pageId: null,
          driveId: null,
          conversationType: 'global',
        }),
        expect.objectContaining({
          actorEmail: 'test@example.com',
        }),
        expect.objectContaining({
          previousContent: 'Content to be deleted',
          aiConversationId: mockConversationId,
        })
      );
    });

    it('should call getActorInfo with userId', async () => {
      const request = createDeleteRequest(mockConversationId, mockMessageId);
      const context = createContext(mockConversationId, mockMessageId);

      await DELETE(request, context);

      expect(getActorInfo).toHaveBeenCalledWith(mockUserId);
    });

    it('should NOT log activity when authentication fails', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = createDeleteRequest(mockConversationId, mockMessageId);
      const context = createContext(mockConversationId, mockMessageId);

      await DELETE(request, context);

      expect(logMessageActivity).not.toHaveBeenCalled();
    });

    it('should NOT log activity when conversation not found', async () => {
      vi.mocked(globalConversationRepository.getConversationById).mockResolvedValue(null);

      const request = createDeleteRequest(mockConversationId, mockMessageId);
      const context = createContext(mockConversationId, mockMessageId);

      await DELETE(request, context);

      expect(logMessageActivity).not.toHaveBeenCalled();
    });

    it('should NOT log activity when message not found', async () => {
      vi.mocked(messageRepository.getMessageInConversation).mockResolvedValue(null);

      const request = createDeleteRequest(mockConversationId, mockMessageId);
      const context = createContext(mockConversationId, mockMessageId);

      await DELETE(request, context);

      expect(logMessageActivity).not.toHaveBeenCalled();
    });
  });
});

describe('the summary a changed message makes stale', () => {
  it.each([
    { kind: 'global', row: { type: 'global', contextId: null }, scope: { source: 'global' } },
    { kind: 'page', row: { type: 'page', contextId: 'page_1' }, scope: { source: 'page', pageId: 'page_1' } },
  ])('should be the one a $kind chat uses, on edit and on delete', async ({ row, scope }) => {
    vi.clearAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(getState).mockResolvedValue(null);
    vi.mocked(globalConversationRepository.getConversationById).mockResolvedValue({ ...mockConversation(), ...row });
    vi.mocked(messageRepository.getMessageInConversation).mockResolvedValue(mockMessage());
    const context = { params: Promise.resolve({ id: mockConversationId, messageId: mockMessageId }) };
    const url = `https://example.com/api/ai/global/${mockConversationId}/messages/${mockMessageId}`;

    expect((await PATCH(new Request(url, { method: 'PATCH', body: JSON.stringify({ content: 'new' }) }), context)).status).toBe(200);
    expect((await DELETE(new Request(url, { method: 'DELETE' }), context)).status).toBe(200);

    expect(vi.mocked(getState).mock.calls).toEqual([[mockConversationId, scope], [mockConversationId, scope]]);
    expect(vi.mocked(invalidate).mock.calls).toEqual([[mockConversationId, scope], [mockConversationId, scope]]);
  });
});

describe('processMessageContentUpdate (pure function)', () => {
  // Use beforeAll to import the actual module once, avoiding repetition
  let processMessageContentUpdate: (existingContent: string, newContent: string) => string;

  beforeAll(async () => {
    const actualModule = await vi.importActual<
      typeof import('@/lib/repositories/message-repository')
    >('@/lib/repositories/message-repository');
    processMessageContentUpdate = actualModule.processMessageContentUpdate;
  });

  it('should return new content for plain text messages', () => {
    const result = processMessageContentUpdate('Old text', 'New text');

    expect(result).toBe('New text');
  });

  it('should return new content for invalid JSON', () => {
    const result = processMessageContentUpdate('not json', 'New text');

    expect(result).toBe('New text');
  });

  it('should preserve structure for messages with textParts', () => {
    const structured = JSON.stringify({
      textParts: ['Original'],
      partsOrder: ['text'],
      originalContent: 'Original',
    });

    const result = processMessageContentUpdate(structured, 'New text');
    const parsed = JSON.parse(result);

    expect(parsed.textParts).toEqual(['New text']);
    expect(parsed.originalContent).toBe('New text');
    expect(parsed.partsOrder).toEqual(['text']);
  });

  it('should return new content when JSON lacks textParts', () => {
    const jsonWithoutTextParts = JSON.stringify({ other: 'data' });

    const result = processMessageContentUpdate(jsonWithoutTextParts, 'New text');

    expect(result).toBe('New text');
  });

  it('should return new content when JSON has textParts but lacks partsOrder', () => {
    const jsonWithTextPartsNoOrder = JSON.stringify({
      textParts: ['Original'],
      originalContent: 'Original',
    });

    const result = processMessageContentUpdate(jsonWithTextPartsNoOrder, 'New text');

    // Without partsOrder, structure preservation should not occur
    expect(result).toBe('New text');
  });

  it('should return new content for empty string', () => {
    const result = processMessageContentUpdate('', 'New text');

    expect(result).toBe('New text');
  });
});
