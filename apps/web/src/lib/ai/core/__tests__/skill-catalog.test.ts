import { describe, it, expect } from 'vitest';
import { BUILTIN_SKILLS, type CommandSummary } from '@pagespace/lib/commands/command-core';
import { buildSkillsPointer, commandsToSearchEntries, listEligibleSkills } from '../skill-catalog';

const userCmd = (trigger: string, description = `Does ${trigger}.`): CommandSummary => ({
  id: `cmd-${trigger}`,
  trigger,
  description,
  scope: 'user',
  type: 'document',
});

describe('listEligibleSkills', () => {
  it('includes every skill when no filtering context (undefined tools)', () => {
    expect(listEligibleSkills(undefined).map((s) => s.name).sort()).toEqual(
      BUILTIN_SKILLS.map((s) => s.trigger).sort()
    );
  });

  it('returns nothing when the agent lacks load_skill (catalog would not be actionable)', () => {
    expect(listEligibleSkills(['create_page', 'replace_lines'])).toEqual([]);
  });

  it('filters by requiredTools (hasAny)', () => {
    const names = listEligibleSkills(['load_skill', 'edit_sheet_cells']).map((s) => s.name);
    expect(names).toContain('spreadsheets');
    expect(names).not.toContain('task-management');
  });
});

describe('commandsToSearchEntries', () => {
  it('excludes builtins and sanitizes descriptions', () => {
    const entries = commandsToSearchEntries([
      { id: 'builtin:help', trigger: 'help', description: 'x', scope: 'builtin', type: 'builtin' },
      userCmd('standup', 'Line1\nLine2'),
    ]);
    expect(entries).toEqual([{ name: 'standup', description: 'Line1 Line2' }]);
  });
});

describe('buildSkillsPointer (the one skills line left in the system prompt)', () => {
  it('is a single line naming the automatic selection and the tool_search + load_skill fallback', () => {
    const line = buildSkillsPointer(['load_skill', 'tool_search']);
    expect(line.trim().split('\n')).toHaveLength(1);
    expect(line).toMatch(/automatically/);
    expect(line).toContain('tool_search');
    expect(line).toContain('load_skill');
  });

  it('lists no skill names: there is no catalog in the prompt', () => {
    const line = buildSkillsPointer(['load_skill']);
    for (const skill of BUILTIN_SKILLS) expect(line).not.toContain(skill.trigger);
  });

  it('never names tool_search when nothing is deferred behind it (it is not registered then)', () => {
    const line = buildSkillsPointer(['load_skill'], { canSearch: false });
    expect(line).not.toContain('tool_search');
    expect(line).toContain('load_skill');
  });

  it('is empty for an agent that cannot load skills', () => {
    expect(buildSkillsPointer(['create_page'])).toBe('');
  });

  it('is stable for a given tool set (prefix-cache safe)', () => {
    expect(buildSkillsPointer(['load_skill'])).toBe(buildSkillsPointer(['load_skill', 'read_page']));
  });
});
