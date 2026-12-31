import { describe, expect, it, vi } from 'vitest';
import type { UIMessage } from 'ai';
import { renderReplaySurface, makeHermetic, type ReplayAgentConfig, type HermeticCall } from '../replay-surface';
import { getBuiltinAgent } from '@pagespace/lib/agents/builtin-agents';
import { CORE_TOOL_NAMES } from '../../core/stub-tools';

const agent = (over: Partial<ReplayAgentConfig> = {}): ReplayAgentConfig => ({
  surface: 'page',
  title: 'Writer',
  systemPrompt: null,
  enabledTools: null,
  toolExposureMode: 'upfront',
  sandboxEnabled: false,
  webSearchEnabled: false,
  provider: 'glm',
  model: 'glm-5.3',
  ...over,
});

const userMessage = (text: string, id = 'u1'): UIMessage => ({ id, role: 'user', parts: [{ type: 'text', text }] });

const NOW = Date.parse('2026-12-01T15:00:00.000Z');

async function render(over: Partial<ReplayAgentConfig> = {}, history: UIMessage[] = [userMessage('hello')]) {
  const calls: HermeticCall[] = [];
  const surface = await renderReplaySurface({
    agent: agent(over),
    history,
    now: NOW,
    timezone: 'UTC',
    codeExecutionEnabled: true,
    execute: (call) => {
      calls.push(call);
      return { success: true, stub: true };
    },
  });
  return { surface, calls };
}

const toolOptions = (context: unknown) => ({ toolCallId: 't1', messages: [], experimental_context: context });

describe('renderReplaySurface', () => {
  it('given a custom prompt, should build a blank-slate page prompt that carries it', async () => {
    const { surface } = await render({ systemPrompt: 'You are the Blog Writer.' });
    expect(surface.system).toContain('You are the Blog Writer.');
  });

  it("given surface imago, should send Imago's persona and take code away from a payer without a sandbox", async () => {
    const paid = await render({ surface: 'imago', sandboxEnabled: true });
    expect(paid.surface.system).toContain(getBuiltinAgent('imago').systemPrompt);
    expect(paid.surface.allowedToolNames).toEqual(expect.arrayContaining(['bash', 'create_tool', 'create_page']));
    const free = await render({ surface: 'imago', sandboxEnabled: false });
    expect(free.surface.allowedToolNames).not.toContain('bash');
  });

  it('given firstConversation, should put the procedure on the last user message only', async () => {
    const lastUser = async (over: Partial<ReplayAgentConfig>) => JSON.stringify((await render({ surface: 'imago', ...over })).surface.messages.at(-1)?.content);
    expect(await lastUser({ firstConversation: true, sandboxEnabled: true })).toContain('Code can run this turn');
    expect(await lastUser({ firstConversation: true })).toContain('Code cannot run in this conversation');
    expect(await lastUser({})).not.toContain('FIRST CONVERSATION');
  });

  it('given upfront mode, should send every allowed tool directly and no tool_search', async () => {
    const { surface } = await render({ enabledTools: ['list_drives', 'create_page', 'list_agents'] });
    expect(Object.keys(surface.tools)).toEqual(expect.arrayContaining(['list_drives', 'create_page', 'list_agents', 'finish', 'ask_user']));
    expect(surface.tools.tool_search).toBeUndefined();
  });

  it('given search mode, should defer non-core tools behind tool_search and execute_tool', async () => {
    const { surface } = await render({ toolExposureMode: 'search' });
    expect(surface.tools.tool_search).toBeDefined();
    expect(surface.tools.execute_tool).toBeDefined();
    const upfront = Object.keys(surface.tools).filter((n) => !['tool_search', 'execute_tool', 'finish', 'notify_user', 'ask_user', 'web_search'].includes(n));
    expect(upfront.every((n) => CORE_TOOL_NAMES.has(n))).toBe(true);
  });

  it('should let the allowlist decide web_search on a page agent, and the switch decide it on Imago', async () => {
    expect((await render()).surface.allowedToolNames).toContain('web_search');
    expect((await render({ enabledTools: ['read_page'], webSearchEnabled: true })).surface.allowedToolNames).not.toContain('web_search');
    expect((await render({ surface: 'imago' })).surface.allowedToolNames).not.toContain('web_search');
    expect((await render({ surface: 'imago', webSearchEnabled: true })).surface.allowedToolNames).toContain('web_search');
  });

  it('given sandboxEnabled off, should strip the sandbox family even when allowlisted', async () => {
    const { surface } = await render({ enabledTools: ['bash', 'read_page'] });
    expect(surface.allowedToolNames).not.toContain('bash');
    const on = await render({ enabledTools: ['bash', 'read_page'], sandboxEnabled: true });
    expect(on.surface.allowedToolNames).toContain('bash');
  });

  it('should put the turn timestamp on the last user message, not the system prompt', async () => {
    const { surface } = await render();
    const last = surface.messages.at(-1);
    expect(last?.role).toBe('user');
    expect(JSON.stringify(last?.content)).toContain('2026');
    expect(surface.system).not.toContain('2026-12-01');
  });

  it('given a valid call, should run the hermetic executor and never the real tool', async () => {
    const { surface, calls } = await render({ enabledTools: ['read_page'] });
    const result = await surface.tools.read_page.execute?.({ pageId: 'p1' }, toolOptions(surface.experimentalContext));
    expect(result).toEqual({ success: true, stub: true });
    expect(calls).toEqual([{ toolName: 'read_page', input: { pageId: 'p1' } }]);
  });

  it('given execute_tool with invalid parameters, should return the real validation error without executing', async () => {
    const { surface, calls } = await render({ toolExposureMode: 'search' });
    const result = await surface.tools.execute_tool.execute?.(
      { tool_name: 'list_agents', parameters: { driveId: 42 } },
      toolOptions(surface.experimentalContext),
    );
    expect(result).toMatchObject({ error: expect.stringContaining('Invalid parameters for "list_agents"') });
    expect(calls).toEqual([]);
  });

  it('given tool_search select:, should return the real schema', async () => {
    const { surface } = await render({ toolExposureMode: 'search' });
    const result = await surface.tools.tool_search.execute?.({ query: 'select:list_agents' }, toolOptions(surface.experimentalContext));
    expect(JSON.stringify(result)).toContain('list_agents');
  });

  it('given load_skill for a built-in skill, should return the real body without the executor', async () => {
    const { surface, calls } = await render({ enabledTools: ['load_skill', 'read_page'] });
    const result = await surface.tools.load_skill.execute?.({ name: 'canvas-websites' }, toolOptions(surface.experimentalContext));
    expect(String(result)).toContain('<skill_instructions name="canvas-websites">');
    expect(calls).toEqual([]);
  });

  it("given the Imago surface, should always use search mode and Imago's prompt", async () => {
    const { surface } = await render({ surface: 'imago' });
    expect(surface.tools.tool_search).toBeDefined();
    expect(surface.system).toContain('You are Imago, the user\'s assistant in PageSpace');
  });

  it('should resolve the stored model through this ref\'s resolver', async () => {
    const { surface } = await render({ provider: 'glm', model: 'glm-5.3' });
    expect(surface).toMatchObject({ provider: 'glm', model: 'glm-5.3' });
  });
});

describe('makeHermetic', () => {
  it('should keep tools without execute untouched', () => {
    const tool = { description: 'x', inputSchema: {} } as never;
    const out = makeHermetic({ ask: tool }, vi.fn());
    expect(out.ask).toBe(tool);
  });

  it('given preloaded skills, should inject each into the turn the way an invoked /skill command is, and nothing without them', async () => {
    const lastUserText = (surface: Awaited<ReturnType<typeof render>>['surface']) => JSON.stringify(surface.messages.at(-1));
    const plain = await render({ toolExposureMode: 'search' });
    expect(lastUserText(plain.surface)).not.toContain('## COMMAND: /');
    const pinned = await render({ toolExposureMode: 'search', preloadSkills: ['find-anything'] });
    expect(lastUserText(pinned.surface)).toContain('## COMMAND: /find-anything');
    expect(pinned.surface.system).toBe(plain.surface.system);
  });

  it('given a preloaded skill that does not exist on this ref, should fail loudly rather than run unpinned', async () => {
    await expect(render({ preloadSkills: ['no-such-skill'] })).rejects.toThrow(/no-such-skill/);
  });
});
