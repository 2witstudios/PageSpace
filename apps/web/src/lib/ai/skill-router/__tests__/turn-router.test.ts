import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { UIMessage } from 'ai';

vi.mock('@/lib/ai/tools/skill-tools', () => ({ resolveSkillForContext: vi.fn() }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { ai: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => ({ info: vi.fn() }) } },
}));

import { resolveSkillForContext } from '@/lib/ai/tools/skill-tools';
import {
  routerCandidates,
  loadedSkillNames,
  buildRoutedSkillsPrompt,
  startTurnSkillRouting,
} from '../turn-router';
import type { RouteOutcome } from '../route-skills';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

const ctx = { userId: 'u1' } as ToolExecutionContext;

describe('routerCandidates', () => {
  it('offers the eligible built-in skills plus the user and drive commands', () => {
    const candidates = routerCandidates({
      allowedToolNames: ['load_skill', 'create_page', 'replace_lines'],
      commands: [
        { id: 'c1', trigger: 'release-notes', description: 'Writes release notes.', scope: 'user', type: 'document' },
        { id: 'builtin:help', trigger: 'help', description: 'x', scope: 'builtin', type: 'builtin' },
      ],
    });
    const triggers = candidates.map((c) => c.trigger);
    expect(triggers).toContain('canvas-websites');
    expect(triggers).not.toContain('sandbox-environment'); // needs bash/spawn_shell
    expect(triggers).not.toContain('help');
    expect(candidates.find((c) => c.trigger === 'release-notes')).toEqual({
      trigger: 'release-notes',
      description: 'Writes release notes.',
      scope: 'user',
    });
  });

  it('offers nothing to an agent that cannot load skills', () => {
    expect(routerCandidates({ allowedToolNames: ['create_page'], commands: [] })).toEqual([]);
  });
});

describe('loadedSkillNames', () => {
  it('finds skills loaded directly or through execute_tool, ignoring failed loads', () => {
    const messages = [
      {
        id: 'a',
        role: 'assistant',
        parts: [
          { type: 'tool-load_skill', toolCallId: '1', state: 'output-available', input: { name: 'spreadsheets' }, output: '<skill_instructions name="spreadsheets">x' },
          { type: 'tool-execute_tool', toolCallId: '2', state: 'output-available', input: { tool_name: 'load_skill', parameters: { name: 'canvas-websites' } }, output: '<skill_instructions name="canvas-websites">' },
          { type: 'tool-load_skill', toolCallId: '3', state: 'output-available', input: { name: 'nope' }, output: 'No skill or command named "nope"' },
        ],
      },
    ] as unknown as UIMessage[];
    expect([...loadedSkillNames(messages)].sort()).toEqual(['canvas-websites', 'spreadsheets']);
  });
});

describe('buildRoutedSkillsPrompt', () => {
  beforeEach(() => vi.mocked(resolveSkillForContext).mockReset());

  const selected = (triggers: string[]): RouteOutcome => ({ status: 'selected', selected: triggers, latencyMs: 5 });

  it('is empty when nothing was selected', async () => {
    expect(await buildRoutedSkillsPrompt({ status: 'abstained', selected: [], latencyMs: 1 }, ctx)).toBe('');
    expect(resolveSkillForContext).not.toHaveBeenCalled();
  });

  it('injects each selected body through the same resolver as load_skill, under one header', async () => {
    vi.mocked(resolveSkillForContext).mockResolvedValue({
      kind: 'inject',
      injection: {
        commandId: 'builtin:spreadsheets',
        trigger: 'spreadsheets',
        label: 'spreadsheets',
        scope: 'builtin',
        description: 'd',
        entryPage: null,
        children: [],
        dynamicContent: 'SHEET BODY',
      },
    });
    const prompt = await buildRoutedSkillsPrompt(selected(['spreadsheets']), ctx);
    expect(resolveSkillForContext).toHaveBeenCalledWith('spreadsheets', ctx);
    expect(prompt).toMatch(/^SKILLS FOR THIS MESSAGE/);
    expect(prompt).toContain('<skill_instructions name="spreadsheets">');
    expect(prompt).toContain('SHEET BODY');
  });

  it('drops a skill the actor can no longer load, and never throws', async () => {
    vi.mocked(resolveSkillForContext).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('db'));
    expect(await buildRoutedSkillsPrompt(selected(['a', 'b']), ctx)).toBe('');
  });
});

describe('startTurnSkillRouting', () => {
  it('abstains without calling anything when no router is configured', async () => {
    const outcome = await startTurnSkillRouting(
      { messages: [], candidates: [{ trigger: 'a', description: 'd' }], exclude: new Set(), log: { surface: 'page', conversationId: 'c' } },
      { router: null },
    );
    expect(outcome).toMatchObject({ status: 'no-router', selected: [] });
  });

  it('never routes to a skill already loaded or invoked this turn', async () => {
    const route = vi.fn(async () => ({ status: 'abstained' as const, selected: [], latencyMs: 1 }));
    await startTurnSkillRouting(
      {
        messages: [],
        candidates: [
          { trigger: 'a', description: 'd' },
          { trigger: 'b', description: 'd' },
        ],
        exclude: new Set(['a']),
        log: { surface: 'global', conversationId: 'c' },
      },
      { router: { route } },
    );
    expect((route.mock.calls[0] as unknown as [{ skills: { trigger: string }[] }])[0].skills.map((s) => s.trigger)).toEqual(['b']);
  });

  it('turns an unexpected router throw into an error outcome', async () => {
    const outcome = await startTurnSkillRouting(
      { messages: [], candidates: [{ trigger: 'a', description: 'd' }], exclude: new Set(), log: { surface: 'page', conversationId: 'c' } },
      { router: { route: async () => { throw new Error('boom'); } } },
    );
    expect(outcome).toMatchObject({ status: 'error', selected: [] });
  });
});

describe('startSkillRoutingForTurn', () => {
  it('excludes chip-invoked commands and skills loaded earlier', async () => {
    const { startSkillRoutingForTurn: start } = await import('../turn-router');
    // No router configured in tests (no env): resolves without throwing.
    const outcome = await start({
      history: [],
      allowedToolNames: ['load_skill', 'create_page'],
      commands: [],
      commandPlans: [
        {
          kind: 'inject',
          injection: { commandId: 'builtin:canvas-websites', trigger: 'canvas-websites', label: 'canvas-websites', scope: 'builtin', description: 'd', entryPage: null, children: [] },
        },
      ],
      permittedSkills: [{ name: 'canvas-websites', pinned: false }],
      log: { surface: 'global', conversationId: 'c' },
    });
    expect(outcome.selected).toEqual([]);
  });

  it('never selects a skill outside the permitted set, even when the decider says yes to all', async () => {
    const { startSkillRoutingForTurn: start } = await import('../turn-router');
    // A router that selects every candidate it is shown.
    const route = vi.fn(async ({ skills }: { skills: readonly { trigger: string }[] }) => ({
      status: 'selected' as const,
      selected: skills.map((s) => s.trigger),
      latencyMs: 1,
    }));
    const outcome = await start(
      {
        history: [],
        allowedToolNames: ['load_skill', 'create_page', 'replace_lines'],
        commands: [
          { id: 'c1', trigger: 'release-notes', description: 'Writes release notes.', scope: 'user', type: 'document' },
          { id: 'c2', trigger: 'secret-playbook', description: 'Not permitted.', scope: 'drive', type: 'document' },
        ],
        commandPlans: [],
        permittedSkills: [
          { name: 'release-notes', pinned: false },
          { name: 'canvas-websites', pinned: false },
          { name: 'spreadsheets', pinned: true },
        ],
        log: { surface: 'page', conversationId: 'c' },
      },
      { router: { route } },
    );
    expect([...outcome.selected].sort()).toEqual(['canvas-websites', 'release-notes']);
    const shown = (route.mock.calls[0] as unknown as [{ skills: { trigger: string }[] }])[0].skills.map((s) => s.trigger);
    expect(shown.sort()).toEqual(['canvas-websites', 'release-notes']);
  });

  it('routes nothing when the agent is permitted no skills', async () => {
    const { startSkillRoutingForTurn: start } = await import('../turn-router');
    const route = vi.fn(async ({ skills }: { skills: readonly { trigger: string }[] }) => ({
      status: skills.length ? ('selected' as const) : ('no-skills' as const),
      selected: skills.map((s) => s.trigger),
      latencyMs: 0,
    }));
    const outcome = await start(
      {
        history: [],
        allowedToolNames: ['load_skill', 'create_page'],
        commands: [],
        commandPlans: [],
        permittedSkills: [],
        log: { surface: 'page', conversationId: 'c' },
      },
      { router: { route } },
    );
    expect(route.mock.calls[0][0].skills).toEqual([]);
    expect(outcome.selected).toEqual([]);
  });
});
