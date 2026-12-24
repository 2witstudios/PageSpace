import { describe, it, expect } from 'vitest';
import { skillSupportedByTools, togglePin, toggleSkill, unavailableSkills } from '../AgentSkillsCard';

describe('skillSupportedByTools', () => {
  it('given a skill with no required tools, should be supported', () => {
    expect(skillSupportedByTools({}, ['read_page'])).toBe(true);
  });

  it('given an agent with unrestricted tools, should be supported', () => {
    expect(skillSupportedByTools({ requiredTools: ['read_sheet'] }, null)).toBe(true);
  });

  it('given an agent with no tools, should support only a skill that needs none', () => {
    expect(skillSupportedByTools({ requiredTools: ['read_sheet'] }, [])).toBe(false);
    expect(skillSupportedByTools({}, [])).toBe(true);
  });

  it('given an agent lacking every required tool, should not be supported', () => {
    expect(skillSupportedByTools({ requiredTools: ['read_sheet'] }, ['read_page'])).toBe(false);
  });
});

describe('togglePin', () => {
  it('given an unpinned skill, should pin it last', () => {
    expect(togglePin(['a'], 'b')).toEqual(['a', 'b']);
  });

  it('given a pinned skill, should unpin it', () => {
    expect(togglePin(['a', 'b'], 'a')).toEqual(['b']);
  });

  it('given five pins already, should not add a sixth', () => {
    expect(togglePin(['a', 'b', 'c', 'd', 'e'], 'f')).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

describe('toggleSkill', () => {
  it('given a ticked skill, should add it once', () => {
    expect(toggleSkill(['a'], [], 'b', true)).toEqual({ enabledSkills: ['a', 'b'], pinnedSkills: [] });
    expect(toggleSkill(['a'], [], 'a', true)).toEqual({ enabledSkills: ['a'], pinnedSkills: [] });
  });

  it('given an unticked pinned skill, should drop its pin too', () => {
    expect(toggleSkill(['a', 'b'], ['b'], 'b', false)).toEqual({ enabledSkills: ['a'], pinnedSkills: [] });
  });
});

describe('unavailableSkills', () => {
  const available = [{ name: 'a' }];

  it('given saved names with no skill behind them, should list each once', () => {
    expect(unavailableSkills(available, ['a', 'gone', 'old'], ['gone'])).toEqual(['gone', 'old']);
  });

  it('given no limit and only available pins, should list nothing', () => {
    expect(unavailableSkills(available, null, ['a'])).toEqual([]);
  });

  it('given a saved name dropped from the form, should still list it, once and in place', () => {
    expect(unavailableSkills(available, ['a', 'old'], [], ['a', 'gone', 'old'])).toEqual(['gone', 'old']);
  });
});
