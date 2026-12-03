import { expect, it, vi } from 'vitest';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const deps = vi.hoisted(() => ({ findSource: vi.fn(), excludedDrives: vi.fn(), place: vi.fn() }));
vi.mock('@pagespace/db/db', () => ({
  db: { select: () => ({ from: () => ({
    innerJoin: () => ({ where: () => ({ limit: deps.findSource }) }),
    where: () => ({ limit: async () => [{ id: 'target' }] }),
  }) }) },
}));
vi.mock('@/lib/agent-workspaces/agent-workspaces-runtime', () => ({
  checkSessionAccess: async () => ({ allowed: true }),
  findSessionRecord: async () => ({ driveId: 'grid-drive', envId: null }),
}));
vi.mock('@pagespace/lib/permissions/conversation-access', () => ({ canAccessConversation: async () => true }));
vi.mock('@pagespace/lib/permissions/permissions', () => ({ canUserEditPage: async () => true, canUserViewPage: async () => true }));
vi.mock('@pagespace/lib/agents/imago-reach', () => ({ imagoExcludedDriveIds: deps.excludedDrives }));
vi.mock('../../core/user-assistant-identity', () => ({ resolveUserAssistantIdentity: async () => ({ kind: 'imago' }) }));
vi.mock('../../tools/actor-permissions', () => ({ canActorViewPage: async () => true, toolActor: (context: { accessActor: unknown }) => context.accessActor }));
vi.mock('@/lib/agent-workspaces/workspace-node-placement', () => ({ placePagePaneForConversation: deps.place }));

import { resolvePresentationHost } from '../presentation-host';
import { pagePresentationTools } from '../../tools/page-presentation-tools';

it('rechecks assistant policy on the actual workspace drive when access changes mid-turn', async () => {
  const grid = { workspaceId: 'workspace', nodeId: 'source' };
  const conversationId = 'conversation';
  const actor = credentialActor('viewer', null);
  deps.findSource.mockResolvedValue([{ type: 'page', contextId: 'agent' }]);
  deps.excludedDrives.mockResolvedValueOnce(new Set()).mockResolvedValue(new Set(['grid-drive']));

  const presentationHost = await resolvePresentationHost({ grid }, conversationId, actor);
  expect(presentationHost).toEqual({ grid });
  const execution = { toolCallId: 'call', messages: [], experimental_context: { presentationHost, accessActor: actor, conversationId } };
  expect(await pagePresentationTools.open_page_pane.execute!({ pageId: 'target' }, execution)).toHaveProperty('error');
  expect(await pagePresentationTools.show_page.execute!({ pageId: 'target' }, execution)).toEqual({ presentation: 'preview', pageId: 'target' });
  expect(deps.place).not.toHaveBeenCalled();
  expect(await resolvePresentationHost({ grid }, conversationId, actor)).toEqual({ grid: null });
  expect(deps.excludedDrives).toHaveBeenCalledWith('viewer', ['grid-drive']);
});
