/**
 * Shells on a NAMED environment (#3318): `spawn_shell({ environmentId })` runs
 * where `bash({ environmentId })` runs, whatever state the conversation's own
 * sandbox is in, and the other shell verbs address the result by shellId.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Tool } from 'ai';
import { createSessionTools, spawnShellInputSchema, type SessionToolsDeps } from '../session-tools';
import type { ToolExecutionContext } from '../../core/types';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { ENV_UNREACHABLE_MESSAGE } from '@pagespace/lib/env-bridge/decide-env-reach';

const USER_ID = 'user-1';
const CONVERSATION = 'conv-caller';
const OWN_WORKSPACE = 'ws-own';
const ENV_WORKSPACE = 'ws-video';
const ENV_ID = 'cmenvvideopipeline000001';
const TARGET = { id: ENV_ID, kind: 'environment' as const, label: 'video-pipeline', driveId: 'drive-1', substrate: 'sprite' as const };
const NAMED = { id: ENV_ID, label: 'video-pipeline' };
const SHELL = {
  shellId: 'shell-env-1',
  workspaceId: ENV_WORKSPACE,
  sessionId: ENV_WORKSPACE,
  ownerId: USER_ID,
  name: 'shell-1',
  agentType: 'shell' as const,
  command: null,
  createdAt: '2026-12-24T00:00:00.000Z',
};
const OWN_DOWN = 'Could not provision this session\'s sandbox (provision_failed).';

/** The incident: the conversation's own sandbox is down, a persistent environment is healthy. */
function makeDeps(over: Partial<SessionToolsDeps> = {}): SessionToolsDeps {
  return {
    findOwnWorkspace: vi.fn(async () => ({ workspaceId: OWN_WORKSPACE, driveId: null, name: 'Workspace', assistantConversationId: CONVERSATION })),
    authorizeAssistantWorkspace: vi.fn(async () => true),
    gateLocalShell: vi.fn(async () => ({ allowed: true })),
    checkWorkspaceAccess: vi.fn(async () => ({ allowed: true })),
    listWorkspaceWorkers: vi.fn(async () => ({ sandbox: 'none' as const, workers: [], shells: [] })),
    listOwnWorkspaces: vi.fn(async () => []),
    listSharedWorkspaces: vi.fn(async () => []),
    ensureOwnSessionSandbox: vi.fn(async () => ({ ok: false as const, error: OWN_DOWN })),
    resolveShellEnvironment: vi.fn(async (_context: unknown, environmentId: string) =>
      environmentId === ENV_ID
        ? { ok: true as const, target: TARGET }
        : { ok: false as const, refusal: { success: false as const, error: ENV_UNREACHABLE_MESSAGE } }),
    ensureEnvironmentWorkspace: vi.fn(async () => ({ ok: true as const, workspaceId: ENV_WORKSPACE, isCallerWorkspace: false })),
    findShellEnvironment: vi.fn(async (_context: unknown, workspaceId: string) => (workspaceId === ENV_WORKSPACE ? TARGET : null)),
    listEnvironmentShells: vi.fn(async () => []),
    spawnShell: vi.fn(async () => ({ ok: true as const, shell: SHELL, panes: { paneCount: 9, nodeId: 'pane-elsewhere' } })),
    findShell: vi.fn(async (shellId: string) => (shellId === SHELL.shellId ? { shellId, workspaceId: ENV_WORKSPACE, name: SHELL.name } : null)),
    killShell: vi.fn(async () => ({ ok: true as const, killed: true, panes: { paneCount: 8, nodeId: 'pane-elsewhere' } })),
    shellIo: {
      read: vi.fn(async () => ({ ok: true as const, live: true, hasOutput: true, output: 'hello' })),
      send: vi.fn(async () => ({ ok: true as const, delivered: true as const })),
    },
    ...over,
  } as SessionToolsDeps;
}

function options(over: Partial<ToolExecutionContext> = {}) {
  return {
    experimental_context: {
      userId: USER_ID,
      accessActor: credentialActor(USER_ID, null),
      conversationId: CONVERSATION,
      chatSource: { type: 'global' },
      ...over,
    } as ToolExecutionContext,
  };
}

async function run(tool: Tool, input: unknown, opts: unknown = options()): Promise<Record<string, unknown>> {
  return (tool.execute as (input: unknown, options: unknown) => Promise<Record<string, unknown>>)(input, opts);
}

beforeEach(() => vi.clearAllMocks());

describe('spawn_shell({ environmentId })', () => {
  it('accepts an environmentId, and still refuses an unknown key', () => {
    expect(spawnShellInputSchema.safeParse({ environmentId: ENV_ID }).success).toBe(true);
    expect(spawnShellInputSchema.safeParse({}).success).toBe(true);
    expect(spawnShellInputSchema.safeParse({ target: ENV_ID }).success).toBe(false);
  });

  it('opens on the named environment while the conversation\'s OWN sandbox is unavailable', async () => {
    const deps = makeDeps();
    const tools = createSessionTools(deps);
    expect(await run(tools.spawn_shell, {})).toEqual({ success: false, error: OWN_DOWN });

    vi.mocked(deps.ensureOwnSessionSandbox).mockClear();
    const result = await run(tools.spawn_shell, { environmentId: ENV_ID, name: 'render' });

    expect(result).toMatchObject({ success: true, shellId: SHELL.shellId, environment: NAMED });
    expect(deps.ensureOwnSessionSandbox).not.toHaveBeenCalled();
    expect(deps.spawnShell).toHaveBeenCalledWith({
      conversationId: CONVERSATION, actor: expect.objectContaining({ userId: USER_ID }), name: 'render', workspaceId: ENV_WORKSPACE,
    });
    // Its pane is in another workspace: these numbers would describe a grid list_panes cannot read.
    expect(result).not.toHaveProperty('paneNodeId');
    expect(result).not.toHaveProperty('paneCount');
  });

  it('reports the pane as usual when the environment is the one this conversation already runs in', async () => {
    const deps = makeDeps({ ensureEnvironmentWorkspace: vi.fn(async () => ({ ok: true as const, workspaceId: OWN_WORKSPACE, isCallerWorkspace: true })) });
    const result = await run(createSessionTools(deps).spawn_shell, { environmentId: ENV_ID });
    expect(result).toMatchObject({ success: true, environment: NAMED, paneNodeId: 'pane-elsewhere', paneCount: 9 });
  });

  it('treats the conversation\'s own id as its own sandbox, exactly as omitting it does', async () => {
    const deps = makeDeps();
    expect(await run(createSessionTools(deps).spawn_shell, { environmentId: CONVERSATION })).toEqual({ success: false, error: OWN_DOWN });
    expect(deps.resolveShellEnvironment).not.toHaveBeenCalled();
  });

  it('refuses an unknown or foreign id with the resolver\'s own refusal, creating nothing', async () => {
    const deps = makeDeps();
    const result = await run(createSessionTools(deps).spawn_shell, { environmentId: 'cmenvsomeoneelses0000001' });
    expect(result).toEqual({ success: false, error: ENV_UNREACHABLE_MESSAGE });
    expect(deps.ensureEnvironmentWorkspace).not.toHaveBeenCalled();
    expect(deps.ensureOwnSessionSandbox).not.toHaveBeenCalled();
    expect(deps.spawnShell).not.toHaveBeenCalled();
  });

  it('refuses an environment outside the calling credential\'s drives before anything is started', async () => {
    const deps = makeDeps();
    const result = await run(createSessionTools(deps).spawn_shell, { environmentId: ENV_ID }, options({ mcpAllowedDriveIds: ['drive-other'] }));
    expect(result).toEqual({ success: false, error: ENV_UNREACHABLE_MESSAGE });
    expect(deps.ensureEnvironmentWorkspace).not.toHaveBeenCalled();
  });

  it('surfaces an environment that could not start, named, and reserves no shell', async () => {
    const deps = makeDeps({ ensureEnvironmentWorkspace: vi.fn(async () => ({ ok: false as const, error: 'not connected' })) });
    expect(await run(createSessionTools(deps).spawn_shell, { environmentId: ENV_ID })).toEqual({ success: false, error: 'not connected', environment: NAMED });
    expect(deps.spawnShell).not.toHaveBeenCalled();
  });

  it('opens no shell on a computer whose access level allows no terminal', async () => {
    const deps = makeDeps({ gateLocalShell: vi.fn(async () => ({ allowed: false, levelDenied: true })) });
    const result = await run(createSessionTools(deps).spawn_shell, { environmentId: ENV_ID });
    expect(result).toMatchObject({ success: false, environment: NAMED });
    expect(result.error).toContain('Files only');
    expect(deps.spawnShell).not.toHaveBeenCalled();
  });
});

describe('send/read/kill_shell address a shell by shellId, whichever environment it runs in', () => {
  it('drives a shell on a named environment, even when the conversation has no workspace', async () => {
    for (const findOwnWorkspace of [makeDeps().findOwnWorkspace, vi.fn(async () => null)]) {
      const deps = makeDeps({ findOwnWorkspace });
      const tools = createSessionTools(deps);
      expect(await run(tools.send_shell, { shellId: SHELL.shellId, keystrokes: 'ls\n' })).toMatchObject({ success: true, delivered: true, environment: NAMED });
      expect(await run(tools.read_shell, { shellId: SHELL.shellId })).toMatchObject({ success: true, output: 'hello', environment: NAMED });
      // The conversation always travels: realtime signs a local terminal as THIS assistant, never as the owner's own pane.
      expect(deps.shellIo.send).toHaveBeenCalledWith(expect.objectContaining({ assistantConversationId: CONVERSATION }));
      expect(deps.shellIo.read).toHaveBeenCalledWith(expect.objectContaining({ assistantConversationId: CONVERSATION }));
      const killed = await run(tools.kill_shell, { shellId: SHELL.shellId });
      expect(killed).toEqual({ success: true, shellId: SHELL.shellId, killed: true, environment: NAMED });
    }
  });

  it.each([
    ['the environment is no longer reachable', { findShellEnvironment: vi.fn(async () => null) }, {}],
    ['its workspace is no longer theirs to use', { checkWorkspaceAccess: vi.fn(async (_a: unknown, id: string) => ({ allowed: id !== ENV_WORKSPACE })) }, {}],
    ['the assistant may not use it', { authorizeAssistantWorkspace: vi.fn(async () => false) }, {}],
    ['it is outside the credential\'s drives', {}, { mcpAllowedDriveIds: ['drive-other'] }],
  ])('refuses when %s', async (_name, over, context) => {
    const deps = makeDeps(over as Partial<SessionToolsDeps>);
    const tools = createSessionTools(deps);
    expect(await run(tools.send_shell, { shellId: SHELL.shellId, keystrokes: 'ls\n' }, options(context))).toMatchObject({ success: false });
    expect(await run(tools.read_shell, { shellId: SHELL.shellId }, options(context))).toMatchObject({ success: false });
    expect(await run(tools.kill_shell, { shellId: SHELL.shellId }, options(context))).toMatchObject({ success: true, killed: false });
    expect(deps.shellIo.send).not.toHaveBeenCalled();
    expect(deps.shellIo.read).not.toHaveBeenCalled();
    expect(deps.killShell).not.toHaveBeenCalled();
  });
});

describe('a computer that asks before each command', () => {
  /** What the runtime answers when `bash` there would wait for the owner's click. */
  const asks = () => ({ gateLocalShell: vi.fn(async (_a: unknown, _w: string, asAssistant?: string) => ({ allowed: true, ...(asAssistant && { asksFirst: true }) })) });

  it('lets no assistant list, type into, read or close a terminal there from another workspace', async () => {
    const deps = makeDeps({
      ...asks(),
      listEnvironmentShells: vi.fn(async () => [{ workspaceId: ENV_WORKSPACE, target: TARGET, shells: [{ shellId: SHELL.shellId, name: SHELL.name, createdAt: SHELL.createdAt }] }]),
    });
    const tools = createSessionTools(deps);
    expect((await run(tools.list_sessions, {})).shells).toEqual([]);
    for (const [tool, input] of [
      [tools.send_shell, { shellId: SHELL.shellId, keystrokes: 'ls\n' }],
      [tools.read_shell, { shellId: SHELL.shellId }],
      [tools.kill_shell, { shellId: SHELL.shellId }],
    ] as const) {
      expect(await run(tool, input)).toEqual({ success: false, error: expect.stringContaining('bash with its environmentId') });
    }
    expect(deps.gateLocalShell).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }), ENV_WORKSPACE, CONVERSATION);
    expect(deps.shellIo.send).not.toHaveBeenCalled();
    expect(deps.shellIo.read).not.toHaveBeenCalled();
    expect(deps.killShell).not.toHaveBeenCalled();
  });

  it('opens none there either, and says to use bash', async () => {
    const deps = makeDeps(asks());
    expect(await run(createSessionTools(deps).spawn_shell, { environmentId: ENV_ID })).toEqual({
      success: false, error: expect.stringContaining('bash with its environmentId'), environment: NAMED,
    });
    expect(deps.spawnShell).not.toHaveBeenCalled();
  });

  describe('inside that computer\'s own workspace', () => {
    const inside = (openedBy: string | null | undefined, over: Partial<SessionToolsDeps> = {}) => makeDeps({
      ...asks(),
      findShell: vi.fn(async (shellId: string) => ({ shellId, workspaceId: OWN_WORKSPACE, name: SHELL.name, openedBy, cold: { tail: 'private', at: new Date(0), hasOutput: true } })),
      ensureEnvironmentWorkspace: vi.fn(async () => ({ ok: true as const, workspaceId: OWN_WORKSPACE, isCallerWorkspace: true })),
      spawnShell: vi.fn(async () => ({ ok: true as const, shell: { ...SHELL, workspaceId: OWN_WORKSPACE }, panes: { paneCount: 9, nodeId: 'pane-1' } })),
      ...over,
    });

    it.each(['owner', 'assistant', null, undefined])('refuses a terminal opened by %s, live or ended', async (openedBy) => {
      const deps = inside(openedBy);
      const tools = createSessionTools(deps);
      for (const result of [await run(tools.send_shell, { shellId: 'sh', keystrokes: 'ls\n' }), await run(tools.read_shell, { shellId: 'sh' })]) {
        expect(result).toEqual({ success: false, error: expect.stringContaining('not opened by an assistant') });
      }
      expect(deps.shellIo.send).not.toHaveBeenCalled();
      expect(deps.shellIo.read).not.toHaveBeenCalled();
    });

    it.each(['none', 'assistant_approved'])('uses one that is %s, and has the terminal service hold the live one to the same rule', async (openedBy) => {
      const deps = inside(openedBy);
      const tools = createSessionTools(deps);
      expect(await run(tools.send_shell, { shellId: 'sh', keystrokes: 'ls\n' })).toMatchObject({ success: true });
      expect(await run(tools.read_shell, { shellId: 'sh' })).toMatchObject({ success: true });
      expect(deps.shellIo.send).toHaveBeenCalledWith(expect.objectContaining({ assistantOpenedOnly: true }));
      expect(deps.shellIo.read).toHaveBeenCalledWith(expect.objectContaining({ assistantOpenedOnly: true }));
    });

    it('asks the owner as soon as it spawns one, before a pane can open it', async () => {
      const deps = inside('none', { findShell: vi.fn(async (shellId: string) => ({ shellId, workspaceId: OWN_WORKSPACE, name: SHELL.name, openedBy: 'none' })) });
      expect(await run(createSessionTools(deps).spawn_shell, { environmentId: ENV_ID })).toMatchObject({ success: true, note: expect.stringContaining('until they approve') });
      expect(deps.shellIo.read).toHaveBeenCalledWith(expect.objectContaining({ shellId: SHELL.shellId, assistantOpenedOnly: true }));
    });

    it('does not claim to have asked when the terminal did not start', async () => {
      const deps = inside('none', { shellIo: { read: vi.fn(async () => ({ ok: true as const, live: false, hasOutput: false, output: '', note: 'No terminal.' })), send: vi.fn() } });
      expect(await run(createSessionTools(deps).spawn_shell, { environmentId: ENV_ID })).toMatchObject({ success: true, note: 'No terminal.' });
    });

    it('restricts nothing where commands run without asking', async () => {
      const deps = inside('owner', { gateLocalShell: vi.fn(async () => ({ allowed: true })) });
      const tools = createSessionTools(deps);
      expect(await run(tools.read_shell, { shellId: 'sh' })).toMatchObject({ success: true });
      expect(await run(tools.spawn_shell, { environmentId: ENV_ID })).toMatchObject({ success: true });
      expect(deps.shellIo.read).toHaveBeenCalledTimes(1);
      expect(deps.shellIo.read).not.toHaveBeenCalledWith(expect.objectContaining({ assistantOpenedOnly: true }));
    });
  });
});

describe('list_sessions shows each shell\'s environment', () => {
  const entry = { shellId: SHELL.shellId, name: SHELL.name, createdAt: SHELL.createdAt };
  const own = { shellId: 'shell-own', name: 'shell-1', createdAt: SHELL.createdAt, environment: { id: CONVERSATION, label: 'own' } };

  it('lists shells on named environments beside the workspace\'s own', async () => {
    const deps = makeDeps({
      listWorkspaceWorkers: vi.fn(async () => ({ sandbox: 'running' as const, workers: [], shells: [own] })),
      listEnvironmentShells: vi.fn(async () => [{ workspaceId: ENV_WORKSPACE, target: TARGET, shells: [entry] }]),
    });
    const result = await run(createSessionTools(deps).list_sessions, {});
    expect(result.shells).toEqual([own, { ...entry, environment: NAMED }]);
    expect(deps.listEnvironmentShells).toHaveBeenCalledWith(expect.objectContaining({ conversationId: CONVERSATION }), OWN_WORKSPACE);
  });

  it('lists them when the conversation has no workspace of its own', async () => {
    const deps = makeDeps({
      findOwnWorkspace: vi.fn(async () => null),
      listEnvironmentShells: vi.fn(async () => [{ workspaceId: ENV_WORKSPACE, target: TARGET, shells: [entry] }]),
    });
    expect((await run(createSessionTools(deps).list_sessions, {})).shells).toEqual([{ ...entry, environment: NAMED }]);
  });

  it('lists only shells the shell verbs would accept', async () => {
    const deps = makeDeps({
      authorizeAssistantWorkspace: vi.fn(async () => false),
      listEnvironmentShells: vi.fn(async () => [{ workspaceId: ENV_WORKSPACE, target: TARGET, shells: [entry] }]),
    });
    expect((await run(createSessionTools(deps).list_sessions, {})).shells).toEqual([]);
  });
});
