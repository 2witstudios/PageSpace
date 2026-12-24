import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ToolExecutionContext } from '../../core/types';

// Mock repository seams - the proper boundary for tests
// Org sign-in policy (SEC-2/3) admits every actor here; tests that exercise a refusal override it.
vi.mock('@pagespace/lib/permissions/actor-authentication', () => ({
  checkActorResourceAuthentication: vi.fn(async () => ({ allowed: true })),
  checkActorDriveAuthentication: vi.fn(async () => ({ allowed: true })),
  filterDrivesForActor: vi.fn(async (_actor: unknown, ids: readonly string[]) => new Set(ids)),
  filterResourcesForActor: vi.fn(async (_actor: unknown, ids: readonly string[]) => new Set(ids)),
  explainOrgAuthenticationDenial: vi.fn(async () => null),
}));
vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
    canUserEditPage: vi.fn(),
}));
vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({
    getActorInfo: vi.fn().mockResolvedValue({
    actorEmail: 'test@example.com',
    actorDisplayName: 'Test User',
  }),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
    loggers: {
    ai: {
      child: vi.fn(() => ({
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      })),
    },
  },
  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));
vi.mock('@pagespace/lib/repositories/agent-repository', () => ({
    agentRepository: {
    findById: vi.fn(),
  },
}));
vi.mock('@pagespace/lib/services/drive-member-service', () => ({
  checkDriveAccess: vi.fn(),
}));

vi.mock('@/services/api/page-mutation-service', () => ({
  applyPageMutation: vi.fn(),
}));

vi.mock('@/lib/websocket', () => ({
  broadcastPageEvent: vi.fn(),
  createPageEventPayload: vi.fn(),
}));

vi.mock('@/lib/logging/mask', () => ({
  maskIdentifier: vi.fn((id) => `***${id?.slice(-4) || ''}`),
}));

vi.mock('../../core/ai-tools', () => ({
  pageSpaceTools: {
    list_drives: { name: 'list_drives' },
    list_pages: { name: 'list_pages' },
    read_page: { name: 'read_page' },
    // Registered like the real thing: a sandbox tool is a VALID name to store,
    // which is exactly why storing it can silently grant nothing (issue #2460).
    bash: { name: 'bash' },
    spawn_shell: { name: 'spawn_shell' },
  },
}));

const loadSavedTools = vi.hoisted(() => vi.fn());
vi.mock('../callable-tool-tools-runtime', () => ({ loadCallableToolsForTurn: loadSavedTools }));

import { agentTools } from '../agent-tools';
import { canUserEditPage } from '@pagespace/lib/permissions/permissions';
import { agentRepository } from '@pagespace/lib/repositories/agent-repository';
import { checkDriveAccess } from '@pagespace/lib/services/drive-member-service';
import { broadcastPageEvent } from '@/lib/websocket';
import { applyPageMutation } from '@/services/api/page-mutation-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const mockAgentRepository = vi.mocked(agentRepository);
const mockCanUserEditPage = vi.mocked(canUserEditPage);
const mockCheckDriveAccess = vi.mocked(checkDriveAccess);
const mockBroadcastPageEvent = vi.mocked(broadcastPageEvent);

describe('agent-tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('update_agent_config', () => {
    it('enabledTools schema accepts null (unrestricted) as well as an array and omission', () => {
      // The bug this guards: `.optional()` alone rejects an explicit `null` before
      // `execute` ever runs, so a model trying to restore an agent it had locked
      // down to `[]` gets a validation error, not the fix. `.nullable()` is what
      // makes `null` a legal argument at all.
      const schema = agentTools.update_agent_config.inputSchema as unknown as {
        safeParse: (input: unknown) => { success: boolean };
      };
      const base = { agentPath: '/d/a', agentId: 'agent-1' };

      expect(schema.safeParse({ ...base, enabledTools: null }).success).toBe(true);
      expect(schema.safeParse({ ...base, enabledTools: [] }).success).toBe(true);
      expect(schema.safeParse({ ...base, enabledTools: ['read_page'] }).success).toBe(true);
      expect(schema.safeParse(base).success).toBe(true);
    });

    it('has correct tool definition', () => {
      expect(agentTools.update_agent_config).toBeDefined();
      expect(agentTools.update_agent_config.description).toContain('AI agent');
    });

    it('requires user authentication', async () => {
      // Arrange
      const context = { toolCallId: '1', messages: [], experimental_context: {} };

      // Act & Assert
      await expect(
        agentTools.update_agent_config.execute!(
          { agentPath: '/drive/agent', agentId: 'agent-1' },
          context
        )
      ).rejects.toThrow('User authentication required');

      // Repository should not be called without auth
      expect(mockAgentRepository.findById).not.toHaveBeenCalled();
    });

    it('throws error when agent not found', async () => {
      // Arrange
      mockAgentRepository.findById.mockResolvedValue(null);

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      // Act & Assert
      await expect(
        agentTools.update_agent_config.execute!(
          { agentPath: '/drive/agent', agentId: 'non-existent' },
          context
        )
      ).rejects.toThrow('AI agent with ID "non-existent" not found');

      // Verify repository was queried with correct ID
      expect(mockAgentRepository.findById).toHaveBeenCalledWith('non-existent');
    });

    it('throws error when user lacks permission', async () => {
      // Arrange
      const mockAgent = {
        id: 'agent-1',
        title: 'My Agent',
        type: 'AI_CHAT',
        driveId: 'drive-1',
        systemPrompt: null,
        enabledTools: null,
        aiProvider: null,
        aiModel: null,
        agentDefinition: null,
        visibleToGlobalAssistant: false,
        includeDrivePrompt: false,
        includePageTree: false,
        pageTreeScope: null,
        sandboxEnabled: false,
        toolExposureMode: 'upfront' as const,
        userScopedAccess: false,
        enabledSkills: null,
        pinnedSkills: [],
        revision: 1,
      };
      mockAgentRepository.findById.mockResolvedValue(mockAgent);
      mockCanUserEditPage.mockResolvedValue(false);

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      // Act & Assert
      await expect(
        agentTools.update_agent_config.execute!(
          { agentPath: '/drive/agent', agentId: 'agent-1' },
          context
        )
      ).rejects.toThrow('Insufficient permissions to update this AI agent');

      // Verify permission check was called with correct params
      expect(mockCanUserEditPage).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-123' }), 'agent-1');
      // Verify applyPageMutation was NOT called
      expect(applyPageMutation).not.toHaveBeenCalled();
    });

    it('validates enabled tools against available tools', async () => {
      // Arrange
      const mockAgent = {
        id: 'agent-1',
        title: 'My Agent',
        type: 'AI_CHAT',
        driveId: 'drive-1',
        systemPrompt: null,
        enabledTools: null,
        aiProvider: null,
        aiModel: null,
        agentDefinition: null,
        visibleToGlobalAssistant: false,
        includeDrivePrompt: false,
        includePageTree: false,
        pageTreeScope: null,
        sandboxEnabled: false,
        toolExposureMode: 'upfront' as const,
        userScopedAccess: false,
        enabledSkills: null,
        pinnedSkills: [],
        revision: 1,
      };
      mockAgentRepository.findById.mockResolvedValue(mockAgent);
      mockCanUserEditPage.mockResolvedValue(true);

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      // Act & Assert
      await expect(
        agentTools.update_agent_config.execute!(
          {
            agentPath: '/drive/agent',
            agentId: 'agent-1',
            enabledTools: ['invalid_tool', 'also_invalid'],
          },
          context
        )
      ).rejects.toThrow('Invalid tools specified');

      // Verify applyPageMutation was NOT called due to validation failure
      expect(applyPageMutation).not.toHaveBeenCalled();
    });

    it('updates agent configuration with system prompt and tools', async () => {
      // Arrange
      const mockAgent = {
        id: 'agent-1',
        title: 'My Agent',
        type: 'AI_CHAT',
        driveId: 'drive-1',
        systemPrompt: 'Old prompt',
        enabledTools: null,
        aiProvider: null,
        aiModel: null,
        agentDefinition: null,
        visibleToGlobalAssistant: false,
        includeDrivePrompt: false,
        includePageTree: false,
        pageTreeScope: null,
        sandboxEnabled: false,
        toolExposureMode: 'upfront' as const,
        userScopedAccess: false,
        enabledSkills: null,
        pinnedSkills: [],
        revision: 2,
      };
      const updatedMockAgent = {
        ...mockAgent,
        systemPrompt: 'New system prompt',
        enabledTools: ['list_drives', 'list_pages'],
        revision: 3,
      };
      // First call returns original, second call (after mutation) returns updated
      mockAgentRepository.findById
        .mockResolvedValueOnce(mockAgent)
        .mockResolvedValueOnce(updatedMockAgent);
      mockCanUserEditPage.mockResolvedValue(true);

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      // Act
      const result = await agentTools.update_agent_config.execute!(
        {
          agentPath: '/drive/agent',
          agentId: 'agent-1',
          systemPrompt: 'New system prompt',
          enabledTools: ['list_drives', 'list_pages'],
        },
        context
      );

      // Assert - verify result payload
      expect(result).toMatchObject({
        success: true,
        id: 'agent-1',
        title: 'My Agent',
        agentConfig: {
          enabledToolsCount: 2,
          enabledTools: ['list_drives', 'list_pages'],
        },
      });

      // Assert - verify mutation was called with correct data including updatedFields
      expect(applyPageMutation).toHaveBeenCalledWith(
        expect.objectContaining({
          pageId: 'agent-1',
          operation: 'agent_config_update',
          updates: expect.objectContaining({
            systemPrompt: 'New system prompt',
            enabledTools: ['list_drives', 'list_pages'],
          }),
          updatedFields: expect.arrayContaining(['systemPrompt', 'enabledTools']),
        })
      );

      // Assert - verify broadcast was called
      expect(mockBroadcastPageEvent).toHaveBeenCalled();
    });

    it('locks an agent down to zero tools with an empty array', async () => {
      const mockAgent = {
        id: 'agent-1', title: 'My Agent', type: 'AI_CHAT', driveId: 'drive-1',
        systemPrompt: null, enabledTools: ['read_page'], aiProvider: null, aiModel: null,
        agentDefinition: null, visibleToGlobalAssistant: false, includeDrivePrompt: false,
        includePageTree: false, pageTreeScope: null, sandboxEnabled: false,
        toolExposureMode: 'upfront' as const, userScopedAccess: false, enabledSkills: null, pinnedSkills: [], revision: 2,
      };
      mockAgentRepository.findById
        .mockResolvedValueOnce(mockAgent)
        .mockResolvedValueOnce({ ...mockAgent, enabledTools: [], revision: 3 });
      mockCanUserEditPage.mockResolvedValue(true);

      await agentTools.update_agent_config.execute!(
        { agentPath: '/drive/agent', agentId: 'agent-1', enabledTools: [] },
        { toolCallId: '1', messages: [], experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext },
      );

      expect(applyPageMutation).toHaveBeenCalledWith(
        expect.objectContaining({ updates: expect.objectContaining({ enabledTools: [] }) }),
      );
    });

    it('restores an agent to unrestricted with an explicit null', async () => {
      // A prior call locked this agent down to `[]`. Passing null is the only way
      // back — `filterToolsForAgentAllowlist` reads `null` as unrestricted.
      const mockAgent = {
        id: 'agent-1', title: 'My Agent', type: 'AI_CHAT', driveId: 'drive-1',
        systemPrompt: null, enabledTools: [] as string[], aiProvider: null, aiModel: null,
        agentDefinition: null, visibleToGlobalAssistant: false, includeDrivePrompt: false,
        includePageTree: false, pageTreeScope: null, sandboxEnabled: false,
        toolExposureMode: 'upfront' as const, userScopedAccess: false, enabledSkills: null, pinnedSkills: [], revision: 2,
      };
      mockAgentRepository.findById
        .mockResolvedValueOnce(mockAgent)
        .mockResolvedValueOnce({ ...mockAgent, enabledTools: null, revision: 3 });
      mockCanUserEditPage.mockResolvedValue(true);

      await agentTools.update_agent_config.execute!(
        { agentPath: '/drive/agent', agentId: 'agent-1', enabledTools: null },
        { toolCallId: '1', messages: [], experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext },
      );

      expect(applyPageMutation).toHaveBeenCalledWith(
        expect.objectContaining({ updates: expect.objectContaining({ enabledTools: null }) }),
      );
    });

    it('omitting enabledTools leaves the current list unchanged', async () => {
      const mockAgent = {
        id: 'agent-1', title: 'My Agent', type: 'AI_CHAT', driveId: 'drive-1',
        systemPrompt: 'Old prompt', enabledTools: ['read_page'], aiProvider: null, aiModel: null,
        agentDefinition: null, visibleToGlobalAssistant: false, includeDrivePrompt: false,
        includePageTree: false, pageTreeScope: null, sandboxEnabled: false,
        toolExposureMode: 'upfront' as const, userScopedAccess: false, enabledSkills: null, pinnedSkills: [], revision: 2,
      };
      mockAgentRepository.findById
        .mockResolvedValueOnce(mockAgent)
        .mockResolvedValueOnce({ ...mockAgent, systemPrompt: 'New prompt', revision: 3 });
      mockCanUserEditPage.mockResolvedValue(true);

      await agentTools.update_agent_config.execute!(
        { agentPath: '/drive/agent', agentId: 'agent-1', systemPrompt: 'New prompt' },
        { toolCallId: '1', messages: [], experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext },
      );

      const call = vi.mocked(applyPageMutation).mock.calls.at(-1)?.[0] as { updates: Record<string, unknown> };
      expect(call.updates).not.toHaveProperty('enabledTools');
    });

    it('updates provider and model settings', async () => {
      // Arrange
      const mockAgent = {
        id: 'agent-1',
        title: 'My Agent',
        type: 'AI_CHAT',
        driveId: 'drive-1',
        systemPrompt: null,
        enabledTools: null,
        aiProvider: null,
        aiModel: null,
        agentDefinition: null,
        visibleToGlobalAssistant: false,
        includeDrivePrompt: false,
        includePageTree: false,
        pageTreeScope: null,
        sandboxEnabled: false,
        toolExposureMode: 'upfront' as const,
        userScopedAccess: false,
        enabledSkills: null,
        pinnedSkills: [],
        revision: 3,
      };
      const updatedMockAgent = {
        ...mockAgent,
        aiProvider: 'google',
        aiModel: 'google/gemini-3.5-flash',
        revision: 4,
      };
      // First call returns original, second call (after mutation) returns updated
      mockAgentRepository.findById
        .mockResolvedValueOnce(mockAgent)
        .mockResolvedValueOnce(updatedMockAgent);
      mockCanUserEditPage.mockResolvedValue(true);

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      // Act
      const result = await agentTools.update_agent_config.execute!(
        {
          agentPath: '/drive/agent',
          agentId: 'agent-1',
          aiProvider: 'google',
          aiModel: 'google/gemini-3.5-flash',
        },
        context
      );

      // Assert - verify result contains updated provider/model
      expect(result).toMatchObject({
        success: true,
        agentConfig: {
          aiProvider: 'google',
          aiModel: 'google/gemini-3.5-flash',
        },
      });

      // Assert - verify repository received correct update data
      expect(applyPageMutation).toHaveBeenCalledWith(
        expect.objectContaining({
          pageId: 'agent-1',
          updates: expect.objectContaining({
            aiProvider: 'google',
            aiModel: 'google/gemini-3.5-flash',
          }),
        })
      );
    });

    it('rejects a hallucinated model id and points to list_models', async () => {
      const mockAgent = {
        id: 'agent-1',
        title: 'My Agent',
        type: 'AI_CHAT',
        driveId: 'drive-1',
        systemPrompt: null,
        enabledTools: null,
        aiProvider: null,
        aiModel: null,
        agentDefinition: null,
        visibleToGlobalAssistant: false,
        includeDrivePrompt: false,
        includePageTree: false,
        pageTreeScope: null,
        sandboxEnabled: false,
        toolExposureMode: 'upfront' as const,
        userScopedAccess: false,
        enabledSkills: null,
        pinnedSkills: [],
        revision: 1,
      };
      mockAgentRepository.findById.mockResolvedValue(mockAgent);
      mockCanUserEditPage.mockResolvedValue(true);

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      await expect(
        agentTools.update_agent_config.execute!(
          {
            agentPath: '/drive/agent',
            agentId: 'agent-1',
            aiProvider: 'openai',
            aiModel: 'openai/gpt-6-ultra',
          },
          context
        )
      ).rejects.toThrow(/list_models/);

      // No write should occur on a rejected model id
      expect(applyPageMutation).not.toHaveBeenCalled();
    });

    it('catches a bad model even when only aiModel is sent (uses stored provider)', async () => {
      const mockAgent = {
        id: 'agent-1',
        title: 'My Agent',
        type: 'AI_CHAT',
        driveId: 'drive-1',
        systemPrompt: null,
        enabledTools: null,
        aiProvider: 'openai',
        aiModel: 'openai/gpt-5.4-nano',
        agentDefinition: null,
        visibleToGlobalAssistant: false,
        includeDrivePrompt: false,
        includePageTree: false,
        pageTreeScope: null,
        sandboxEnabled: false,
        toolExposureMode: 'upfront' as const,
        userScopedAccess: false,
        enabledSkills: null,
        pinnedSkills: [],
        revision: 1,
      };
      mockAgentRepository.findById.mockResolvedValue(mockAgent);
      mockCanUserEditPage.mockResolvedValue(true);

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      await expect(
        agentTools.update_agent_config.execute!(
          { agentPath: '/drive/agent', agentId: 'agent-1', aiModel: 'openai/not-real' },
          context
        )
      ).rejects.toThrow(/not a valid model/);
      expect(applyPageMutation).not.toHaveBeenCalled();
    });

    it('rejects a model set with no provider on a fresh agent (no stored provider)', async () => {
      const mockAgent = {
        id: 'agent-1',
        title: 'My Agent',
        type: 'AI_CHAT',
        driveId: 'drive-1',
        systemPrompt: null,
        enabledTools: null,
        aiProvider: null,
        aiModel: null,
        agentDefinition: null,
        visibleToGlobalAssistant: false,
        includeDrivePrompt: false,
        includePageTree: false,
        pageTreeScope: null,
        sandboxEnabled: false,
        toolExposureMode: 'upfront' as const,
        userScopedAccess: false,
        enabledSkills: null,
        pinnedSkills: [],
        revision: 1,
      };
      mockAgentRepository.findById.mockResolvedValue(mockAgent);
      mockCanUserEditPage.mockResolvedValue(true);

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      await expect(
        agentTools.update_agent_config.execute!(
          { agentPath: '/drive/agent', agentId: 'agent-1', aiModel: 'openai/gpt-6-ultra' },
          context
        )
      ).rejects.toThrow(/provider/i);
      expect(applyPageMutation).not.toHaveBeenCalled();
    });

    it('allows an arbitrary model for a dynamic provider (ollama)', async () => {
      const mockAgent = {
        id: 'agent-1',
        title: 'My Agent',
        type: 'AI_CHAT',
        driveId: 'drive-1',
        systemPrompt: null,
        enabledTools: null,
        aiProvider: null,
        aiModel: null,
        agentDefinition: null,
        visibleToGlobalAssistant: false,
        includeDrivePrompt: false,
        includePageTree: false,
        pageTreeScope: null,
        sandboxEnabled: false,
        toolExposureMode: 'upfront' as const,
        userScopedAccess: false,
        enabledSkills: null,
        pinnedSkills: [],
        revision: 1,
      };
      const updatedMockAgent = {
        ...mockAgent,
        aiProvider: 'ollama',
        aiModel: 'llama3.1:70b-custom',
        revision: 2,
      };
      mockAgentRepository.findById
        .mockResolvedValueOnce(mockAgent)
        .mockResolvedValueOnce(updatedMockAgent);
      mockCanUserEditPage.mockResolvedValue(true);

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      const result = await agentTools.update_agent_config.execute!(
        {
          agentPath: '/drive/agent',
          agentId: 'agent-1',
          aiProvider: 'ollama',
          aiModel: 'llama3.1:70b-custom',
        },
        context
      );

      expect(result).toMatchObject({ success: true });
      expect(applyPageMutation).toHaveBeenCalled();
    });

    it('updates visibility and context settings', async () => {
      // Arrange
      const mockAgent = {
        id: 'agent-1',
        title: 'My Agent',
        type: 'AI_CHAT',
        driveId: 'drive-1',
        systemPrompt: null,
        enabledTools: null,
        aiProvider: null,
        aiModel: null,
        agentDefinition: null,
        visibleToGlobalAssistant: false,
        includeDrivePrompt: false,
        includePageTree: false,
        pageTreeScope: null,
        sandboxEnabled: false,
        toolExposureMode: 'upfront' as const,
        userScopedAccess: false,
        enabledSkills: null,
        pinnedSkills: [],
        revision: 4,
      };
      mockAgentRepository.findById.mockResolvedValue(mockAgent);
      mockCanUserEditPage.mockResolvedValue(true);

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      // Act
      const result = await agentTools.update_agent_config.execute!(
        {
          agentPath: '/drive/agent',
          agentId: 'agent-1',
          visibleToGlobalAssistant: true,
          includeDrivePrompt: true,
          includePageTree: true,
          pageTreeScope: 'drive',
        },
        context
      );

      // Assert
      expect(result).toMatchObject({
        success: true,
        updatedFields: expect.arrayContaining([
          'visibleToGlobalAssistant',
          'includeDrivePrompt',
          'includePageTree',
          'pageTreeScope',
        ]),
      });

      // Verify repository received correct update data
      expect(applyPageMutation).toHaveBeenCalledWith(
        expect.objectContaining({
          pageId: 'agent-1',
          updates: expect.objectContaining({
            visibleToGlobalAssistant: true,
            includeDrivePrompt: true,
            includePageTree: true,
            pageTreeScope: 'drive',
          }),
        })
      );
    });

    it('rejects a non-owner attempt to change userScopedAccess', async () => {
      const mockAgent = {
        id: 'agent-1',
        title: 'My Agent',
        type: 'AI_CHAT',
        driveId: 'drive-1',
        systemPrompt: null,
        enabledTools: null,
        aiProvider: null,
        aiModel: null,
        agentDefinition: null,
        visibleToGlobalAssistant: false,
        includeDrivePrompt: false,
        includePageTree: false,
        pageTreeScope: null,
        sandboxEnabled: false,
        toolExposureMode: 'upfront' as const,
        userScopedAccess: false,
        enabledSkills: null,
        pinnedSkills: [],
        revision: 1,
      };
      mockAgentRepository.findById.mockResolvedValue(mockAgent);
      mockCanUserEditPage.mockResolvedValue(true);
      mockCheckDriveAccess.mockResolvedValue({ isOwner: false, isAdmin: true, isMember: true, drive: null });

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      await expect(
        agentTools.update_agent_config.execute!(
          { agentPath: '/drive/agent', agentId: 'agent-1', userScopedAccess: true },
          context
        )
      ).rejects.toThrow('Only the drive owner can change this agent\'s user-scoped access setting');

      expect(mockCheckDriveAccess).toHaveBeenCalledWith('drive-1', expect.objectContaining({ userId: 'user-123' }));
      expect(applyPageMutation).not.toHaveBeenCalled();
    });

    it('allows the drive owner to enable userScopedAccess', async () => {
      const mockAgent = {
        id: 'agent-1',
        title: 'My Agent',
        type: 'AI_CHAT',
        driveId: 'drive-1',
        systemPrompt: null,
        enabledTools: null,
        aiProvider: null,
        aiModel: null,
        agentDefinition: null,
        visibleToGlobalAssistant: false,
        includeDrivePrompt: false,
        includePageTree: false,
        pageTreeScope: null,
        sandboxEnabled: false,
        toolExposureMode: 'upfront' as const,
        userScopedAccess: false,
        enabledSkills: null,
        pinnedSkills: [],
        revision: 1,
      };
      const updatedMockAgent = { ...mockAgent, userScopedAccess: true, revision: 2 };
      mockAgentRepository.findById
        .mockResolvedValueOnce(mockAgent)
        .mockResolvedValueOnce(updatedMockAgent);
      mockCanUserEditPage.mockResolvedValue(true);
      mockCheckDriveAccess.mockResolvedValue({ isOwner: true, isAdmin: true, isMember: true, drive: null });

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      const result = await agentTools.update_agent_config.execute!(
        { agentPath: '/drive/agent', agentId: 'agent-1', userScopedAccess: true },
        context
      );

      expect(result).toMatchObject({ success: true, updatedFields: expect.arrayContaining(['userScopedAccess']) });
      expect(applyPageMutation).toHaveBeenCalledWith(
        expect.objectContaining({
          pageId: 'agent-1',
          updates: expect.objectContaining({ userScopedAccess: true }),
        })
      );
    });


    /**
     * Issue #2460: the reporter's 24-tool sandbox config was "accepted and
     * echoed back on every submission" while every worker ran with page tools
     * only. Both halves of that are fixed here — the switch is settable through
     * the tool, and the echo reports what the config BECOMES, not just what it
     * stores.
     */
    describe('a saved tool (tool__<name>) in enabledTools', () => {
      const agent = {
        id: 'agent-1', title: 'Quote Builder', type: 'AI_CHAT', driveId: 'drive-1',
        systemPrompt: null, enabledTools: null as string[] | null, aiProvider: null, aiModel: null,
        agentDefinition: null, visibleToGlobalAssistant: false, includeDrivePrompt: false,
        includePageTree: false, pageTreeScope: null, sandboxEnabled: true,
        toolExposureMode: 'upfront' as const, userScopedAccess: false, enabledSkills: null, pinnedSkills: [], revision: 1,
      };
      const context = {
        toolCallId: '1', messages: [],
        experimental_context: { userId: 'user-123', accessActor: credentialActor('user-123', null) } as ToolExecutionContext,
      };
      const give = (enabledTools: string[]) =>
        agentTools.update_agent_config.execute!({ agentPath: '/home/quote-builder', agentId: 'agent-1', enabledTools }, context);

      beforeEach(() => {
        mockAgentRepository.findById.mockResolvedValue(agent);
        mockCanUserEditPage.mockResolvedValue(true);
        loadSavedTools.mockResolvedValue([{ name: 'quote_job' }]);
      });

      it('given one the person can reach in the agent\'s drive, should store it', async () => {
        await give(['tool__quote_job', 'bash']);
        expect(loadSavedTools).toHaveBeenCalledWith(expect.anything(), 'drive-1');
        expect(applyPageMutation).toHaveBeenCalledWith(
          expect.objectContaining({ updates: expect.objectContaining({ enabledTools: ['tool__quote_job', 'bash'] }) }),
        );
      });

      it('given one they cannot reach, should refuse it and store nothing', async () => {
        await expect(give(['tool__someone_elses', 'bash'])).rejects.toThrow('Invalid tools specified: tool__someone_elses');
        expect(applyPageMutation).not.toHaveBeenCalled();
      });

      it('given one the agent already has but the person cannot reach, should keep it', async () => {
        mockAgentRepository.findById.mockResolvedValue({ ...agent, enabledTools: ['tool__colleagues'] });
        await give(['tool__colleagues', 'read_page']);
        expect(applyPageMutation).toHaveBeenCalledWith(
          expect.objectContaining({ updates: expect.objectContaining({ enabledTools: ['tool__colleagues', 'read_page'] }) }),
        );
      });

      it('given no saved tool, should not look any up', async () => {
        await give(['read_page']);
        expect(loadSavedTools).not.toHaveBeenCalled();
      });
    });

    describe('the sandbox switch and the effective tool surface', () => {
      const agentFixture = (over: Record<string, unknown> = {}) => ({
        id: 'agent-1',
        title: 'Scraper Runner',
        type: 'AI_CHAT',
        driveId: 'drive-1',
        systemPrompt: null,
        enabledTools: null,
        aiProvider: null,
        aiModel: null,
        agentDefinition: null,
        visibleToGlobalAssistant: false,
        includeDrivePrompt: false,
        includePageTree: false,
        pageTreeScope: null,
        sandboxEnabled: false,
        toolExposureMode: 'upfront' as 'upfront' | 'search',
        userScopedAccess: false,
        enabledSkills: null,
        pinnedSkills: [],
        revision: 1,
        ...over,
      });

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      it('writes sandboxEnabled — the one gate that was UI-only while 23 sibling fields were tool-writable', async () => {
        mockAgentRepository.findById
          .mockResolvedValueOnce(agentFixture())
          .mockResolvedValueOnce(agentFixture({ sandboxEnabled: true, enabledTools: ['bash'] }));
        mockCanUserEditPage.mockResolvedValue(true);

        const result = await agentTools.update_agent_config.execute!(
          {
            agentPath: '/drive/agent',
            agentId: 'agent-1',
            enabledTools: ['bash'],
            sandboxEnabled: true,
          },
          context
        ) as Record<string, unknown>;

        expect(applyPageMutation).toHaveBeenCalledWith(
          expect.objectContaining({
            updates: expect.objectContaining({ sandboxEnabled: true, enabledTools: ['bash'] }),
            updatedFields: expect.arrayContaining(['sandboxEnabled']),
          })
        );
        expect(result).toMatchObject({
          agentConfig: { effectiveTools: ['bash'], blockedTools: [], sandboxEnabled: true },
        });
        // Granting the switch is not the same as promising the compute will
        // run: the payer-tier gate is per conversation, so the echo says so
        // rather than implying a guarantee it cannot check here.
        expect((result.warnings as string[]).join(' ')).toContain('payer tier');
      });

      it('given sandbox tools stored while the switch is off, reports them as BLOCKED instead of confirming them', async () => {
        mockAgentRepository.findById
          .mockResolvedValueOnce(agentFixture())
          .mockResolvedValueOnce(agentFixture({ enabledTools: ['read_page', 'bash', 'spawn_shell'] }));
        mockCanUserEditPage.mockResolvedValue(true);

        const result = await agentTools.update_agent_config.execute!(
          {
            agentPath: '/drive/agent',
            agentId: 'agent-1',
            enabledTools: ['read_page', 'bash', 'spawn_shell'],
          },
          context
        ) as Record<string, unknown>;

        expect(result).toMatchObject({
          agentConfig: {
            // STORED — unchanged, still the whole list…
            enabledTools: ['read_page', 'bash', 'spawn_shell'],
            enabledToolsCount: 3,
            // …EFFECTIVE — what the agent will actually be able to call.
            effectiveTools: ['read_page'],
            blockedTools: [
              { tool: 'bash', gate: 'sandbox_disabled' },
              { tool: 'spawn_shell', gate: 'sandbox_disabled' },
            ],
            sandboxEnabled: false,
          },
        });
        expect(String(result.message)).toContain('will NOT be granted');
        expect((result.warnings as string[]).join(' ')).toContain('sandboxEnabled');
      });

      it('given search exposure, distinguishes tools reached through tool_search from tools not granted at all', async () => {
        mockAgentRepository.findById
          .mockResolvedValueOnce(agentFixture())
          .mockResolvedValueOnce(
            agentFixture({
              enabledTools: ['read_page', 'list_drives'],
              toolExposureMode: 'search',
            })
          );
        mockCanUserEditPage.mockResolvedValue(true);

        const result = await agentTools.update_agent_config.execute!(
          {
            agentPath: '/drive/agent',
            agentId: 'agent-1',
            enabledTools: ['read_page', 'list_drives'],
          },
          context
        ) as Record<string, unknown>;

        expect(result).toMatchObject({
          agentConfig: {
            effectiveTools: ['read_page', 'list_drives'],
            blockedTools: [],
            // Both are core, so search mode defers neither — the point is that
            // deferral is reported as its own thing and never as a block.
            toolsReachedBySearch: [],
            toolExposureMode: 'search',
          },
        });
      });
    });

    it('given an EMPTY enabledTools array, stores it as an empty allowlist — never as "unrestricted"', async () => {
      // `filterToolsForAgentAllowlist` reads [] as "no tools" and null as "every
      // tool". Folding [] into null turned an attempt to lock an agent down into
      // a grant of the entire registry — the divergence of #2460 pointing the
      // dangerous way.
      const locked = {
        id: 'agent-1',
        title: 'My Agent',
        type: 'AI_CHAT',
        driveId: 'drive-1',
        systemPrompt: null,
        enabledTools: null,
        aiProvider: null,
        aiModel: null,
        agentDefinition: null,
        visibleToGlobalAssistant: false,
        includeDrivePrompt: false,
        includePageTree: false,
        pageTreeScope: null,
        sandboxEnabled: false,
        toolExposureMode: 'upfront' as const,
        userScopedAccess: false,
        enabledSkills: null,
        pinnedSkills: [],
        revision: 1,
      };
      mockAgentRepository.findById
        .mockResolvedValueOnce(locked)
        .mockResolvedValueOnce({ ...locked, enabledTools: [] });
      mockCanUserEditPage.mockResolvedValue(true);

      const result = await agentTools.update_agent_config.execute!(
        { agentPath: '/drive/agent', agentId: 'agent-1', enabledTools: [] },
        {
          toolCallId: '1',
          messages: [],
          experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
        }
      ) as Record<string, unknown>;

      expect(applyPageMutation).toHaveBeenCalledWith(
        expect.objectContaining({ updates: expect.objectContaining({ enabledTools: [] }) })
      );
      expect(result).toMatchObject({
        agentConfig: { enabledToolsCount: 0, effectiveTools: [], blockedTools: [] },
      });
    });

    it('throws error when agent is deleted during mutation', async () => {
      // Arrange
      const mockAgent = {
        id: 'agent-1',
        title: 'My Agent',
        type: 'AI_CHAT',
        driveId: 'drive-1',
        systemPrompt: null,
        enabledTools: null,
        aiProvider: null,
        aiModel: null,
        agentDefinition: null,
        visibleToGlobalAssistant: false,
        includeDrivePrompt: false,
        includePageTree: false,
        pageTreeScope: null,
        sandboxEnabled: false,
        toolExposureMode: 'upfront' as const,
        userScopedAccess: false,
        enabledSkills: null,
        pinnedSkills: [],
        revision: 1,
      };
      // First call returns the agent, second call (after mutation) returns null
      mockAgentRepository.findById
        .mockResolvedValueOnce(mockAgent)
        .mockResolvedValueOnce(null);
      mockCanUserEditPage.mockResolvedValue(true);

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      // Act & Assert
      await expect(
        agentTools.update_agent_config.execute!(
          {
            agentPath: '/drive/agent',
            agentId: 'agent-1',
            systemPrompt: 'New prompt',
          },
          context
        )
      ).rejects.toThrow('Agent "My Agent" was deleted during the update operation');

      // Verify mutation was called before the error
      expect(applyPageMutation).toHaveBeenCalled();
      // Verify broadcast was NOT called since the operation failed
      expect(mockBroadcastPageEvent).not.toHaveBeenCalled();
    });

    it('handles repository errors gracefully', async () => {
      // Arrange
      mockAgentRepository.findById.mockRejectedValue(new Error('Database connection failed'));

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      // Act & Assert
      await expect(
        agentTools.update_agent_config.execute!(
          { agentPath: '/drive/agent', agentId: 'agent-1' },
          context
        )
      ).rejects.toThrow('Failed to update agent configuration');
    });
  });
});
