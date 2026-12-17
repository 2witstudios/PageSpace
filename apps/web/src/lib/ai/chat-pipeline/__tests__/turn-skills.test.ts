import { describe, it, expect, vi } from 'vitest';
import type { ModelMessage } from 'ai';

vi.mock('@/lib/ai/tools/skill-tools', () => ({ resolveSkillForContext: vi.fn() }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { ai: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => ({ info: vi.fn() }) } },
}));

import { startTurnSkills, turnContextAppender, type TurnSkills } from '../turn-skills';

const turnInput = {
  history: [],
  allowedToolNames: ['load_skill', 'create_page', 'replace_lines'],
  catalog: {
    commands: [
      { id: 'c1', trigger: 'release-notes', description: 'Writes release notes.', scope: 'user' as const, type: 'document' as const },
      { id: 'c2', trigger: 'secret-playbook', description: 'Not permitted.', scope: 'drive' as const, type: 'document' as const },
    ],
    permittedSkills: [
      { name: 'release-notes', description: 'Writes release notes.', scope: 'user' as const, commandId: 'c1', pinned: false },
    ],
  },
  commandPlans: [],
  conversationId: 'conv-1',
};

describe('startTurnSkills', () => {
  it('routes only over the catalog\'s permitted skills and logs under the given surface', async () => {
    const route = vi.fn(async (_input: { skills: readonly { trigger: string }[] }) => ({
      status: 'abstained' as const,
      selected: [],
      latencyMs: 1,
    }));
    const skills = startTurnSkills('global', turnInput, { router: { route } });
    expect(await skills.routedSkillsPrompt({})).toBe('');
    const shown = (route.mock.calls[0] as unknown as [{ skills: { trigger: string }[] }])[0].skills.map((s) => s.trigger);
    expect(shown).toEqual(['release-notes']);
  });
});

describe('turnContextAppender', () => {
  it('appends the routed skills with the other volatile fragments to the last user message', async () => {
    const skills: TurnSkills = { routedSkillsPrompt: vi.fn(async () => 'SKILLS FOR THIS MESSAGE: X') };
    const ctx = { userId: 'u1' };
    const toSent = await turnContextAppender(['create_page'], skills, ctx, {
      timestampPrompt: 'TIME',
      mentionPrompt: '',
      commandPrompt: '',
      history: [],
    });
    expect(skills.routedSkillsPrompt).toHaveBeenCalledWith(ctx);
    const [message] = toSent([{ role: 'user', content: 'hello' }] as ModelMessage[]);
    const text = JSON.stringify(message.content);
    expect(text).toContain('hello');
    expect(text).toContain('TIME');
    expect(text).toContain('SKILLS FOR THIS MESSAGE: X');
  });
});
