/**
 * Contract tests for PATCH/DELETE /api/ai/chat/messages/[messageId]
 *
 * These tests verify the Request → Response contract and boundary obligations.
 * Database operations are mocked at the repository seam.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { PATCH, DELETE } from '../route';
import type { SessionAuthResult, AuthError } from '@/lib/auth';

// Mock the repository seam (boundary)
// The reader cutover (Phase 4 PR 12) folded `chat-message-repository` into
// this module, so the read seam (`getMessageById`) and the pure
// `processMessageContentUpdate` are mocked here alongside the writes.
vi.mock('@/lib/repositories/message-repository', () => ({
  messageRepository: {
    getMessageById: vi.fn(),
    editPageMessage: vi.fn().mockResolvedValue(undefined),
    softDeletePageMessage: vi.fn().mockResolvedValue(undefined),
    editGlobalMessage: vi.fn().mockResolvedValue(undefined),
    softDeleteGlobalMessage: vi.fn().mockResolvedValue(undefined),
  },
  processMessageContentUpdate: vi.fn((existing, newContent) => newContent),
}));

vi.mock('@/lib/websocket/broadcast-triggered-by', () => ({
  resolveTriggeredBy: vi
    .fn()
    .mockResolvedValue({ userId: 'user_123', displayName: 'Tester', browserSessionId: '' }),
}));

// The caller's own conversation; who may open one is covered against Postgres in
// conversation-access-writes.integration.test.ts.
vi.mock('@/lib/repositories/conversation-repository', () => ({
  conversationRepository: {
    getConversation: vi.fn().mockResolvedValue({ userId: 'user_123', isShared: false, isActive: true, type: 'page', contextId: 'page_123' }),
  },
}));
vi.mock('@pagespace/lib/permissions/actor-authentication', () => ({
  checkActorResourceAuthentication: vi.fn().mockResolvedValue({ allowed: true }),
}));

// Mock auth (boundary)
vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn(),
  checkMCPPageScope: vi.fn(),
  canPrincipalViewPage: vi.fn().mockResolvedValue(true),
  canPrincipalEditPage: vi.fn(async (auth: { userId: string }, pageId: string) => {
    const { canUserEditPage } = await import('@pagespace/lib/permissions/permissions');
    return canUserEditPage(credentialActor(auth.userId, null), pageId);
  }),
}));

// Mock permissions (boundary)
vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
    canUserEditPage: vi.fn(),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
    loggers: {
    api: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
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

// Mock database for page lookup (boundary)
vi.mock('@pagespace/db/db', () => ({
  db: {
    query: {
      pages: {
        findFirst: vi.fn(),
      },
    },
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: {},
}));

import { messageRepository } from '@/lib/repositories/message-repository';
import { getActorInfo, logMessageActivity } from '@pagespace/lib/monitoring/activity-logger';
import { db } from '@pagespace/db/db';
import { authenticateRequestWithOptions, isAuthError, checkMCPPageScope } from '@/lib/auth';
import { canUserEditPage } from '@pagespace/lib/permissions/permissions'
import { loggers } from '@pagespace/lib/logging/logger-config';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

// Type for page lookup mock (matches Drizzle schema)
type PageType = 'DOCUMENT' | 'FOLDER' | 'CHANNEL' | 'AI_CHAT' | 'CANVAS' | 'FILE' | 'SHEET' | 'TASK_LIST' | 'CODE';
type PageTreeScope = 'children' | 'drive';
type ProcessingStatus = 'pending' | 'processing' | 'completed' | 'failed';

type PageLookupResult = {
  id: string;
  title: string;
  type: PageType;
  content: string;
  isPaginated: boolean;
  position: number;
  isTrashed: boolean;
  driveId: string;
  parentId: string | null;
  createdAt: Date;
  updatedAt: Date;
  revision: number;
  contentRevision: number;
  stateHash: string | null;
  aiProvider: string | null;
  aiModel: string | null;
  systemPrompt: string | null;
  enabledTools: unknown;
  includeDrivePrompt: boolean;
  agentDefinition: string | null;
  visibleToGlobalAssistant: boolean;
  includePageTree: boolean;
  pageTreeScope: PageTreeScope | null;
  toolExposureMode: 'upfront' | 'search';
  userScopedAccess: boolean;
  enabledSkills: string[] | null;
  pinnedSkills: string[];
  orbColor: string | null;
  dreamEnabled: boolean;
  sandboxEnabled: boolean;
  defaultEnvId: string | null;
  siteMode: boolean;
  description: string | null;
  fileSize: number | null;
  mimeType: string | null;
  originalFileName: string | null;
  filePath: string | null;
  fileMetadata: unknown;
  processingStatus: ProcessingStatus | null;
  processingError: string | null;
  processedAt: Date | null;
  extractionMethod: string | null;
  extractionMetadata: unknown;
  contentHash: string | null;
  trashedAt: Date | null;
  originalParentId: string | null;
  contentMode: 'html' | 'markdown';
  excludeFromSearch: boolean;
  isPrivate: boolean;
  createdBy: string | null;
};

const mockPageLookup = (overrides: Partial<PageLookupResult> = {}): PageLookupResult => ({
  id: 'page_123',
  title: 'Test Page',
  type: 'DOCUMENT',
  content: '',
  isPaginated: false,
  position: 0,
  isTrashed: false,
  driveId: 'drive_123',
  parentId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  revision: 0,
  contentRevision: 0,
  stateHash: null,
  aiProvider: null,
  aiModel: null,
  systemPrompt: null,
  enabledTools: null,
  includeDrivePrompt: false,
  agentDefinition: null,
  visibleToGlobalAssistant: true,
  includePageTree: false,
  pageTreeScope: 'children',
  toolExposureMode: 'upfront',
  userScopedAccess: false,
  enabledSkills: null,
  pinnedSkills: [],
  orbColor: null,
  dreamEnabled: false,
  sandboxEnabled: false,
  defaultEnvId: null,
  siteMode: false,
  description: null,
  fileSize: null,
  mimeType: null,
  originalFileName: null,
  filePath: null,
  fileMetadata: null,
  processingStatus: 'pending',
  processingError: null,
  processedAt: null,
  extractionMethod: null,
  extractionMetadata: null,
  contentHash: null,
  trashedAt: null,
  originalParentId: null,
  contentMode: 'html',
  excludeFromSearch: false,
  isPrivate: false,
  createdBy: null,
  ...overrides,
});

// Test fixtures
const mockUserId = 'user_123';
const mockMessageId = 'msg_123';
const mockPageId = 'page_123';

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

const mockChatMessage = (overrides: Partial<{
  id: string;
  pageId: string;
  content: string;
  userId: string | null;
  messageType: 'standard' | 'todo_list';
  status: 'streaming' | 'complete' | 'interrupted';
}> = {}) => ({
  id: overrides.id || mockMessageId,
  pageId: overrides.pageId || mockPageId,
  conversationId: 'conv_123',
  userId: overrides.userId ?? mockUserId,
  role: 'user',
  content: overrides.content || 'Hello, AI!',
  messageType: overrides.messageType || 'standard' as const,
  isActive: true,
  createdAt: new Date(),
  editedAt: null,
  toolCalls: null,
  toolResults: null,
  source: null,
  status: overrides.status || 'complete' as const,
});

const createContext = (messageId: string) => ({
  params: Promise.resolve({ messageId }),
});

describe('PATCH /api/ai/chat/messages/[messageId]', () => {
  const createPatchRequest = (messageId: string, body: Record<string, unknown>) =>
    new Request(`https://example.com/api/ai/chat/messages/${messageId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });

  beforeEach(() => {
    vi.clearAllMocks();

    // Default: authenticated user
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);

    // Default: MCP scope check passes (null = no error)
    vi.mocked(checkMCPPageScope).mockResolvedValue(null);

    // Default: permission granted
    vi.mocked(canUserEditPage).mockResolvedValue(true);

    // Default: message exists
    vi.mocked(messageRepository.getMessageById).mockResolvedValue(mockChatMessage());

    // Default: update succeeds
    vi.mocked(messageRepository.editPageMessage).mockResolvedValue(undefined);

    // Default: page lookup for driveId
    vi.mocked(db.query.pages.findFirst).mockResolvedValue(mockPageLookup());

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

      const request = createPatchRequest(mockMessageId, { content: 'Updated' });
      const context = createContext(mockMessageId);

      const response = await PATCH(request, context);

      expect(response.status).toBe(401);
    });
  });

  describe('validation', () => {
    it('should return 400 when content is missing', async () => {
      const request = createPatchRequest(mockMessageId, {});
      const context = createContext(mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toContain('Content is required');
    });

    it('should return 400 when content is not a string', async () => {
      const request = createPatchRequest(mockMessageId, { content: 123 });
      const context = createContext(mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toContain('must be a string');
    });

    it('should return 400 when content is empty string', async () => {
      const request = createPatchRequest(mockMessageId, { content: '' });
      const context = createContext(mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toContain('Content is required');
    });
  });

  describe('resource not found', () => {
    it('should return 404 when message does not exist', async () => {
      vi.mocked(messageRepository.getMessageById).mockResolvedValue(null);

      const request = createPatchRequest(mockMessageId, { content: 'Updated' });
      const context = createContext(mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe('Message not found');
    });

    it('should return 409 when the message is a still-streaming placeholder', async () => {
      vi.mocked(messageRepository.getMessageById).mockResolvedValue(mockChatMessage({ status: 'streaming' }));

      const request = createPatchRequest(mockMessageId, { content: 'Updated' });
      const context = createContext(mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(409);
      expect(body.error).toMatch(/still generating/i);
      expect(messageRepository.editPageMessage).not.toHaveBeenCalled();
    });
  });

  describe('authorization', () => {
    it('should return 403 when user lacks edit permission', async () => {
      vi.mocked(canUserEditPage).mockResolvedValue(false);

      const request = createPatchRequest(mockMessageId, { content: 'Updated' });
      const context = createContext(mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toContain('permission to edit');
    });

    it('should check permission with message pageId', async () => {
      const request = createPatchRequest(mockMessageId, { content: 'Updated' });
      const context = createContext(mockMessageId);

      await PATCH(request, context);

      expect(canUserEditPage).toHaveBeenCalledWith(expect.objectContaining({ userId: mockUserId }), mockPageId);
    });

    it('should log warning when permission denied', async () => {
      vi.mocked(canUserEditPage).mockResolvedValue(false);

      const request = createPatchRequest(mockMessageId, { content: 'Updated' });
      const context = createContext(mockMessageId);

      await PATCH(request, context);

      expect(loggers.api.warn).toHaveBeenCalledWith(
        'Edit message permission denied',
        expect.objectContaining({
          messageId: '***_123',
          userId: '***_123',
        })
      );
    });
  });

  describe('successful update', () => {
    it('should update message content and return success', async () => {
      const request = createPatchRequest(mockMessageId, { content: 'Updated content' });
      const context = createContext(mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.message).toBe('Message updated successfully');
    });

    it('should pass processed content to repository', async () => {
      const request = createPatchRequest(mockMessageId, { content: 'Updated content' });
      const context = createContext(mockMessageId);

      await PATCH(request, context);

      expect(messageRepository.editPageMessage).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: mockMessageId, updatedContent: 'Updated content' })
      );
    });

    it('should call processMessageContentUpdate with existing and new content', async () => {
      const { processMessageContentUpdate } = await import('@/lib/repositories/message-repository');
      const existingMessage = mockChatMessage({ content: 'Existing content' });
      vi.mocked(messageRepository.getMessageById).mockResolvedValue(existingMessage);

      const request = createPatchRequest(mockMessageId, { content: 'New content' });
      const context = createContext(mockMessageId);

      await PATCH(request, context);

      expect(processMessageContentUpdate).toHaveBeenCalledWith('Existing content', 'New content');
    });

    it('should log successful edit', async () => {
      const request = createPatchRequest(mockMessageId, { content: 'Updated' });
      const context = createContext(mockMessageId);

      await PATCH(request, context);

      expect(loggers.api.info).toHaveBeenCalledWith(
        'Message edited successfully',
        expect.objectContaining({
          messageId: '***_123',
          userId: '***_123',
        })
      );
    });
  });

  describe('error handling', () => {
    it('should return 500 when repository throws', async () => {
      vi.mocked(messageRepository.editPageMessage).mockRejectedValue(
        new Error('Database error')
      );

      const request = createPatchRequest(mockMessageId, { content: 'Updated' });
      const context = createContext(mockMessageId);

      const response = await PATCH(request, context);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to edit message');
      expect(loggers.api.error).toHaveBeenCalledWith('Error editing message', expect.objectContaining({ message: 'Database error' }));
    });
  });

  describe('activity logging boundary', () => {
    it('should log message_update with content diff on successful PATCH', async () => {
      const existingMessage = mockChatMessage({ content: 'Original content' });
      vi.mocked(messageRepository.getMessageById).mockResolvedValue(existingMessage);

      const request = createPatchRequest(mockMessageId, { content: 'Updated content' });
      const context = createContext(mockMessageId);

      await PATCH(request, context);

      expect(logMessageActivity).toHaveBeenCalledWith(
        mockUserId,
        'message_update',
        expect.objectContaining({
          id: mockMessageId,
          pageId: mockPageId,
          driveId: 'drive_123',
          conversationType: 'ai_chat',
        }),
        expect.objectContaining({
          actorEmail: 'test@example.com',
        }),
        expect.objectContaining({
          previousContent: 'Original content',
          newContent: 'Updated content',
        })
      );
    });

    it('should call getActorInfo with userId', async () => {
      const request = createPatchRequest(mockMessageId, { content: 'Updated' });
      const context = createContext(mockMessageId);

      await PATCH(request, context);

      expect(getActorInfo).toHaveBeenCalledWith(mockUserId);
    });

    it('should NOT log activity when authentication fails', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = createPatchRequest(mockMessageId, { content: 'Updated' });
      const context = createContext(mockMessageId);

      await PATCH(request, context);

      expect(logMessageActivity).not.toHaveBeenCalled();
    });

    it('should NOT log activity when message not found', async () => {
      vi.mocked(messageRepository.getMessageById).mockResolvedValue(null);

      const request = createPatchRequest(mockMessageId, { content: 'Updated' });
      const context = createContext(mockMessageId);

      await PATCH(request, context);

      expect(logMessageActivity).not.toHaveBeenCalled();
    });

    it('should NOT log activity when permission denied', async () => {
      vi.mocked(canUserEditPage).mockResolvedValue(false);

      const request = createPatchRequest(mockMessageId, { content: 'Updated' });
      const context = createContext(mockMessageId);

      await PATCH(request, context);

      expect(logMessageActivity).not.toHaveBeenCalled();
    });

    it('should handle null driveId when page not found', async () => {
      vi.mocked(db.query.pages.findFirst).mockResolvedValue(undefined);

      const request = createPatchRequest(mockMessageId, { content: 'Updated' });
      const context = createContext(mockMessageId);

      await PATCH(request, context);

      expect(logMessageActivity).toHaveBeenCalledWith(
        mockUserId,
        'message_update',
        expect.objectContaining({
          driveId: null,
        }),
        expect.objectContaining({
          actorEmail: 'test@example.com',
        }),
        expect.objectContaining({
          previousContent: 'Hello, AI!',
          newContent: 'Updated',
        })
      );
    });
  });
});

describe('DELETE /api/ai/chat/messages/[messageId]', () => {
  const createDeleteRequest = (messageId: string) =>
    new Request(`https://example.com/api/ai/chat/messages/${messageId}`, {
      method: 'DELETE',
    });

  beforeEach(() => {
    vi.clearAllMocks();

    // Default: authenticated user
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockWebAuth(mockUserId));
    vi.mocked(isAuthError).mockReturnValue(false);

    // Default: MCP scope check passes (null = no error)
    vi.mocked(checkMCPPageScope).mockResolvedValue(null);

    // Default: permission granted
    vi.mocked(canUserEditPage).mockResolvedValue(true);

    // Default: message exists
    vi.mocked(messageRepository.getMessageById).mockResolvedValue(mockChatMessage());

    // Default: delete succeeds
    vi.mocked(messageRepository.softDeletePageMessage).mockResolvedValue(undefined);

    // Default: page lookup for driveId
    vi.mocked(db.query.pages.findFirst).mockResolvedValue(mockPageLookup());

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

      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      const response = await DELETE(request, context);

      expect(response.status).toBe(401);
    });
  });

  describe('resource not found', () => {
    it('should return 404 when message does not exist', async () => {
      vi.mocked(messageRepository.getMessageById).mockResolvedValue(null);

      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      const response = await DELETE(request, context);
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.error).toBe('Message not found');
    });

    it('should return 409 when the message is a still-streaming placeholder', async () => {
      vi.mocked(messageRepository.getMessageById).mockResolvedValue(mockChatMessage({ status: 'streaming' }));

      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      const response = await DELETE(request, context);
      const body = await response.json();

      expect(response.status).toBe(409);
      expect(body.error).toMatch(/still generating/i);
      expect(messageRepository.softDeletePageMessage).not.toHaveBeenCalled();
    });
  });

  describe('authorization', () => {
    it('should return 403 when user lacks edit permission', async () => {
      vi.mocked(canUserEditPage).mockResolvedValue(false);

      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      const response = await DELETE(request, context);
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toContain('permission to delete');
    });

    it('should log warning when permission denied', async () => {
      vi.mocked(canUserEditPage).mockResolvedValue(false);

      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      await DELETE(request, context);

      expect(loggers.api.warn).toHaveBeenCalledWith(
        'Delete message permission denied',
        expect.objectContaining({
          messageId: '***_123',
          userId: '***_123',
        })
      );
    });
  });

  describe('successful deletion', () => {
    it('should soft delete message and return success', async () => {
      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      const response = await DELETE(request, context);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.message).toBe('Message deleted successfully');
    });

    it('should call softDeleteMessage with messageId', async () => {
      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      await DELETE(request, context);

      expect(messageRepository.softDeletePageMessage).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: mockMessageId })
      );
    });

    it('should log successful deletion', async () => {
      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      await DELETE(request, context);

      expect(loggers.api.info).toHaveBeenCalledWith(
        'Message deleted successfully',
        expect.objectContaining({
          messageId: '***_123',
          userId: '***_123',
        })
      );
    });
  });

  describe('error handling', () => {
    it('should return 500 when repository throws', async () => {
      vi.mocked(messageRepository.softDeletePageMessage).mockRejectedValue(
        new Error('Database error')
      );

      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      const response = await DELETE(request, context);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to delete message');
      expect(loggers.api.error).toHaveBeenCalledWith('Error deleting message', expect.objectContaining({ message: 'Database error' }));
    });
  });

  describe('activity logging boundary', () => {
    it('should log message_delete with previous content on successful DELETE', async () => {
      const existingMessage = mockChatMessage({ content: 'Content to be deleted' });
      vi.mocked(messageRepository.getMessageById).mockResolvedValue(existingMessage);

      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      await DELETE(request, context);

      expect(logMessageActivity).toHaveBeenCalledWith(
        mockUserId,
        'message_delete',
        expect.objectContaining({
          id: mockMessageId,
          pageId: mockPageId,
          driveId: 'drive_123',
          conversationType: 'ai_chat',
        }),
        expect.objectContaining({
          actorEmail: 'test@example.com',
        }),
        expect.objectContaining({
          previousContent: 'Content to be deleted',
        })
      );
    });

    it('should call getActorInfo with userId', async () => {
      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      await DELETE(request, context);

      expect(getActorInfo).toHaveBeenCalledWith(mockUserId);
    });

    it('should NOT log activity when authentication fails', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      await DELETE(request, context);

      expect(logMessageActivity).not.toHaveBeenCalled();
    });

    it('should NOT log activity when message not found', async () => {
      vi.mocked(messageRepository.getMessageById).mockResolvedValue(null);

      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      await DELETE(request, context);

      expect(logMessageActivity).not.toHaveBeenCalled();
    });

    it('should NOT log activity when permission denied', async () => {
      vi.mocked(canUserEditPage).mockResolvedValue(false);

      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      await DELETE(request, context);

      expect(logMessageActivity).not.toHaveBeenCalled();
    });

    it('should handle null driveId when page not found', async () => {
      vi.mocked(db.query.pages.findFirst).mockResolvedValue(undefined);

      const request = createDeleteRequest(mockMessageId);
      const context = createContext(mockMessageId);

      await DELETE(request, context);

      expect(logMessageActivity).toHaveBeenCalledWith(
        mockUserId,
        'message_delete',
        expect.objectContaining({
          driveId: null,
        }),
        expect.objectContaining({
          actorEmail: 'test@example.com',
        }),
        expect.objectContaining({
          previousContent: 'Hello, AI!',
        })
      );
    });
  });
});

describe('processMessageContentUpdate (pure function)', () => {
  it('should return new content for plain text messages', async () => {
    const actualModule = await vi.importActual<
      typeof import('@/lib/repositories/message-repository')
    >('@/lib/repositories/message-repository');
    const { processMessageContentUpdate } = actualModule;

    const result = processMessageContentUpdate('Old text', 'New text');

    expect(result).toBe('New text');
  });

  it('should return new content for invalid JSON', async () => {
    const actualModule = await vi.importActual<
      typeof import('@/lib/repositories/message-repository')
    >('@/lib/repositories/message-repository');
    const { processMessageContentUpdate } = actualModule;

    const result = processMessageContentUpdate('not json', 'New text');

    expect(result).toBe('New text');
  });

  it('should preserve structure for messages with textParts', async () => {
    const actualModule = await vi.importActual<
      typeof import('@/lib/repositories/message-repository')
    >('@/lib/repositories/message-repository');
    const { processMessageContentUpdate } = actualModule;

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

  it('should return new content when JSON lacks textParts', async () => {
    const actualModule = await vi.importActual<
      typeof import('@/lib/repositories/message-repository')
    >('@/lib/repositories/message-repository');
    const { processMessageContentUpdate } = actualModule;

    const jsonWithoutTextParts = JSON.stringify({ other: 'data' });

    const result = processMessageContentUpdate(jsonWithoutTextParts, 'New text');

    expect(result).toBe('New text');
  });
});
