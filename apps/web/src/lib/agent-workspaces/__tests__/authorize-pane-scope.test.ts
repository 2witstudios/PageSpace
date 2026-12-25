// @vitest-environment node
/**
 * BINDING A PANE IS A PERMISSION DECISION (security review HIGH 1, attack B).
 *
 * A write payload carries a free `targetId` + `kind`. A route that validated
 * session access ONLY — never the target — would let anyone with a workspace of
 * their own bind an arbitrary conversation, shell, or page id and read the
 * resolved title back out of the response. This is the write half of that fix (the read half is
 * the label resolution in `workspace-node-runtime.ts`); belt and braces,
 * because the row a bad bind leaves behind outlives the request that made it.
 */
import { describe, it, expect, vi } from 'vitest';
import { authorizePaneScope, authorizePaneTargets, type PaneScopeAuthorityDeps } from '../authorize-pane-scope';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const VIEWER = 'viewer-1';
const WORKSPACE = 'ws-1';
const OTHER_WORKSPACE = 'ws-2';

const deps = (overrides: Partial<PaneScopeAuthorityDeps> = {}): PaneScopeAuthorityDeps => ({
  findConversation: vi.fn(async () => null),
  findShellWorkspace: vi.fn(async () => null),
  canViewPage: vi.fn(async () => false),
  canOpenWorkspace: vi.fn(async () => true),
  passesSignInPolicy: vi.fn(async () => true),
  ...overrides,
});

const scopeOf = (kind: 'chat' | 'terminal' | 'page' | 'ports', targetId: string | null) => ({
  kind,
  targetId,
});

describe('page scopes', () => {
  it('REFUSES a page the caller cannot view — the title oracle over pages', async () => {
    const d = deps({ canViewPage: vi.fn(async () => false) });
    expect(
      await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('page', 'page-secret') }, d),
    ).toBe(false);
    expect(d.canViewPage).toHaveBeenCalledWith(expect.objectContaining({ userId: VIEWER }), 'page-secret');
  });

  it('allows a page the caller can view', async () => {
    const d = deps({ canViewPage: vi.fn(async () => true) });
    expect(
      await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('page', 'page-ok') }, d),
    ).toBe(true);
  });
});

describe('terminal scopes', () => {
  it('REFUSES a shell that lives in a different workspace', async () => {
    const d = deps({ findShellWorkspace: vi.fn(async () => OTHER_WORKSPACE) });
    expect(
      await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('terminal', 'shell-x') }, d),
    ).toBe(false);
  });

  it('REFUSES a shell that does not exist', async () => {
    const d = deps({ findShellWorkspace: vi.fn(async () => null) });
    expect(
      await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('terminal', 'nope') }, d),
    ).toBe(false);
  });

  it('allows a shell of THIS workspace', async () => {
    const d = deps({ findShellWorkspace: vi.fn(async () => WORKSPACE) });
    expect(
      await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('terminal', 'shell-own') }, d),
    ).toBe(true);
  });
});

describe('chat scopes', () => {
  it('REFUSES every chat when the caller may not open the workspace', async () => {
    for (const workspaceId of [null, WORKSPACE]) {
      const d = deps({ findConversation: vi.fn(async () => conversation({ userId: VIEWER, workspaceId })), canOpenWorkspace: vi.fn(async () => false) });
      expect(
        await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('chat', 'mine') }, d),
      ).toBe(false);
      expect(d.canOpenWorkspace).toHaveBeenCalledWith(expect.objectContaining({ userId: VIEWER }), WORKSPACE);
    }
  });

  const conversation = (over: Partial<{ userId: string; isShared: boolean; type: string; contextId: string | null; workspaceId: string | null }>) => ({
    userId: 'someone-else',
    isShared: false,
    type: 'global',
    contextId: null,
    workspaceId: null,
    ...over,
  });

  it('REFUSES a foreign private conversation — the universal title oracle', async () => {
    const d = deps({ findConversation: vi.fn(async () => conversation({ workspaceId: OTHER_WORKSPACE })) });
    expect(
      await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('chat', 'conv-victim') }, d),
    ).toBe(false);
  });

  it('REFUSES a conversation that does not exist — no existence oracle either', async () => {
    const d = deps({ findConversation: vi.fn(async () => null) });
    expect(
      await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('chat', 'made-up') }, d),
    ).toBe(false);
  });

  it('allows a conversation already bound to THIS workspace', async () => {
    const d = deps({ findConversation: vi.fn(async () => conversation({ workspaceId: WORKSPACE })) });
    expect(
      await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('chat', 'conv-here') }, d),
    ).toBe(true);
  });

  it("allows the caller's OWN conversation from anywhere", async () => {
    const d = deps({ findConversation: vi.fn(async () => conversation({ userId: VIEWER })) });
    expect(
      await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('chat', 'conv-mine') }, d),
    ).toBe(true);
  });

  it('allows a shared page conversation whose page the caller can view', async () => {
    const d = deps({
      findConversation: vi.fn(async () => conversation({ isShared: true, type: 'page', contextId: 'page-1' })),
      canViewPage: vi.fn(async () => true),
    });
    expect(
      await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('chat', 'conv-shared') }, d),
    ).toBe(true);
  });

  it('REFUSES a shared page conversation whose page the caller CANNOT view', async () => {
    const d = deps({
      findConversation: vi.fn(async () => conversation({ isShared: true, type: 'page', contextId: 'page-1' })),
      canViewPage: vi.fn(async () => false),
    });
    expect(
      await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('chat', 'conv-shared') }, d),
    ).toBe(false);
  });
});

describe('an unbound picker pane', () => {
  it('needs no authority — there is no target yet', async () => {
    const d = deps();
    expect(
      await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('chat', null) }, d),
    ).toBe(true);
    expect(d.findConversation).not.toHaveBeenCalled();
  });
});

describe('ports scopes', () => {
  it('authorizes only when the target IS this workspace — containment is the whole rule', async () => {
    const d = deps();
    expect(await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('ports', WORKSPACE) }, d)).toBe(true);
    // A ports pane must not point at some other session's sandbox.
    expect(await authorizePaneScope({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, scope: scopeOf('ports', OTHER_WORKSPACE) }, d)).toBe(false);
  });
});

describe('several targets in one write', () => {
  const chat = async (id: string) => ({ userId: id === 'theirs' ? 'someone-else' : VIEWER, isShared: false, type: 'global', contextId: null, workspaceId: null });
  const authorize = (d: PaneScopeAuthorityDeps, ids: string[]) =>
    authorizePaneTargets({ viewer: credentialActor(VIEWER, null), workspaceId: WORKSPACE, targets: ids.map((id) => scopeOf('chat', id)) }, d);

  it('asks once whether the workspace may be opened, and for each chat whether it may be shown', async () => {
    const d = deps({ findConversation: vi.fn(chat) });
    expect(await authorize(d, ['one', 'two', 'three'])).toBe(true);
    expect(d.canOpenWorkspace).toHaveBeenCalledTimes(1);
    expect(await authorize(d, ['one', 'theirs'])).toBe(false);
  });

  it('REFUSES them all when the workspace may not be opened, and asks again on the next write', async () => {
    const d = deps({ findConversation: vi.fn(chat), canOpenWorkspace: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true) });
    expect(await authorize(d, ['one', 'two'])).toBe(false);
    expect(await authorize(d, ['one', 'two'])).toBe(true);
  });
});
