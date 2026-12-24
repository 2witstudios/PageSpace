import { describe, it, expect } from 'vitest';
import {
  agentSkillSettings,
  RETIRED_SKILL_REPLACEMENTS,
  BUILTIN_SKILL_SUMMARIES,
  findPermittedSkill,
  FULL_SKILL_ACCESS,
  listPermittedSkills,
  listPinnedSkills,
  MAX_PINNED_SKILLS,
  parseSkillSettingsUpdate,
} from '../skill-access';
import { BUILTIN_COMMANDS, BUILTIN_SKILLS, type CommandSummary } from '../command-core';

const personal: CommandSummary = {
  id: 'cmd-personal',
  trigger: 'release-checklist',
  description: 'Ship a release.',
  scope: 'user',
  type: 'document',
  entryPageId: 'page-personal',
};
const drive: CommandSummary = {
  id: 'cmd-drive',
  trigger: 'onboard-client',
  description: 'Onboard a client.',
  scope: 'drive',
  type: 'document',
  entryPageId: 'page-drive',
  driveId: 'drive-1',
};
const help: CommandSummary = {
  id: 'builtin:help',
  trigger: 'help',
  description: 'List commands.',
  scope: 'builtin',
  type: 'builtin',
};

const names = (skills: { name: string }[]) => skills.map((skill) => skill.name);

describe('listPermittedSkills', () => {
  it('given full access and no tool context, should permit every built-in skill and every user/drive command', () => {
    const permitted = listPermittedSkills({
      commands: [...BUILTIN_SKILL_SUMMARIES, personal, drive],
      settings: FULL_SKILL_ACCESS,
    });

    expect(names(permitted)).toEqual([
      ...BUILTIN_SKILLS.map((skill) => skill.trigger),
      'release-checklist',
      'onboard-client',
    ]);
  });

  it('given plain built-ins such as /help, should never treat them as skills', () => {
    const permitted = listPermittedSkills({ commands: [help, personal], settings: FULL_SKILL_ACCESS });

    expect(names(permitted)).toEqual(['release-checklist']);
  });

  it('given an agent without a built-in skill\'s required tools, should not permit that skill', () => {
    const permitted = listPermittedSkills({
      commands: BUILTIN_SKILL_SUMMARIES,
      availableTools: ['read_sheet'],
      settings: FULL_SKILL_ACCESS,
    });

    expect(names(permitted)).toEqual(['spreadsheets']);
  });

  it('given an owner selection, should permit only the selected skills', () => {
    const permitted = listPermittedSkills({
      commands: [...BUILTIN_SKILL_SUMMARIES, personal, drive],
      settings: { enabledSkills: ['spreadsheets', 'onboard-client'], pinnedSkills: [] },
    });

    expect(names(permitted)).toEqual(['spreadsheets', 'onboard-client']);
  });

  it('given a selected built-in whose tools the agent lacks, should still not permit it', () => {
    const permitted = listPermittedSkills({
      commands: BUILTIN_SKILL_SUMMARIES,
      availableTools: ['read_page'],
      settings: { enabledSkills: ['spreadsheets'], pinnedSkills: [] },
    });

    expect(permitted).toEqual([]);
  });

  it('given a selected command the actor cannot reach, should not invent it', () => {
    const permitted = listPermittedSkills({
      commands: BUILTIN_SKILL_SUMMARIES,
      settings: { enabledSkills: ['onboard-client'], pinnedSkills: [] },
    });

    expect(permitted).toEqual([]);
  });

  it('given an empty selection, should permit nothing', () => {
    const permitted = listPermittedSkills({
      commands: [...BUILTIN_SKILL_SUMMARIES, personal],
      settings: { enabledSkills: [], pinnedSkills: [] },
    });

    expect(permitted).toEqual([]);
  });

  it('given a command, should carry its id, scope and entry page and mark pins', () => {
    const [skill] = listPermittedSkills({
      commands: [personal],
      settings: { enabledSkills: null, pinnedSkills: ['release-checklist'] },
    });

    expect(skill).toEqual({
      name: 'release-checklist',
      description: 'Ship a release.',
      scope: 'user',
      commandId: 'cmd-personal',
      entryPageId: 'page-personal',
      pinned: true,
    });
  });

  it('given a skill name, should find it among the permitted skills only', () => {
    const permitted = listPermittedSkills({
      commands: [personal],
      settings: FULL_SKILL_ACCESS,
    });

    expect(findPermittedSkill(permitted, 'release-checklist')?.commandId).toBe('cmd-personal');
    expect(findPermittedSkill(permitted, 'onboard-client')).toBeUndefined();
  });

  it('should only reference built-ins that exist in the registry', () => {
    expect(BUILTIN_SKILL_SUMMARIES.every((summary) =>
      BUILTIN_COMMANDS.some((command) => command.trigger === summary.trigger && command.kind === 'skill')
    )).toBe(true);
  });
});

describe('listPinnedSkills', () => {
  it('given pins, should return the permitted ones in pin order and drop the rest', () => {
    const settings = { enabledSkills: ['spreadsheets', 'release-checklist'], pinnedSkills: ['release-checklist', 'canvas-websites', 'spreadsheets'] };
    const permitted = listPermittedSkills({ commands: [...BUILTIN_SKILL_SUMMARIES, personal], settings });

    expect(names(listPinnedSkills(permitted, settings))).toEqual(['release-checklist', 'spreadsheets']);
  });

  it('given more pins than the cap, should keep the first MAX_PINNED_SKILLS', () => {
    const settings = { enabledSkills: null, pinnedSkills: BUILTIN_SKILLS.map((skill) => skill.trigger) };
    const permitted = listPermittedSkills({ commands: BUILTIN_SKILL_SUMMARIES, settings });

    expect(listPinnedSkills(permitted, settings)).toHaveLength(MAX_PINNED_SKILLS);
  });
});

describe('agentSkillSettings', () => {
  it('given unset columns, should default to every supported skill and no pins', () => {
    expect(agentSkillSettings({ enabledSkills: null, pinnedSkills: null })).toEqual({
      enabledSkills: null,
      pinnedSkills: [],
    });
  });

  it('given stored lists, should keep strings once each and drop anything else', () => {
    expect(
      agentSkillSettings({ enabledSkills: ['a', 'a', 3, 'b'], pinnedSkills: ['b', {}] })
    ).toEqual({ enabledSkills: ['a', 'b'], pinnedSkills: ['b'] });
  });

  it('given a malformed selection, should fall back to the default rather than lock the agent out', () => {
    expect(agentSkillSettings({ enabledSkills: 'everything' }).enabledSkills).toBeNull();
  });

  it('given a selection saved before the skills were merged, should carry each retired skill to its replacement', () => {
    expect(
      agentSkillSettings({
        enabledSkills: ['safe-page-editing', 'check-before-refusing', 'deferred-tool-calling', 'spreadsheets'],
        pinnedSkills: ['build-what-you-lack'],
      })
    ).toEqual({
      enabledSkills: ['page-editing', 'tool-calling', 'spreadsheets'],
      pinnedSkills: ['code-your-own-tools'],
    });
  });

  it('given pagespace-world-model, should keep both skills it was split into', () => {
    expect(agentSkillSettings({ enabledSkills: ['pagespace-world-model'] }).enabledSkills).toEqual([
      'tool-calling',
      'code-your-own-tools',
    ]);
  });

  it('given every retired name, should map to a skill that exists', () => {
    for (const replacements of Object.values(RETIRED_SKILL_REPLACEMENTS)) {
      for (const name of replacements) expect(BUILTIN_SKILLS.map((s) => s.trigger)).toContain(name);
    }
  });
});

describe('parseSkillSettingsUpdate', () => {
  it('given nothing, should change nothing', () => {
    expect(parseSkillSettingsUpdate({})).toEqual({ ok: true, value: {} });
  });

  it('given null, should restore every supported skill', () => {
    expect(parseSkillSettingsUpdate({ enabledSkills: null })).toEqual({ ok: true, value: { enabledSkills: null } });
  });

  it('given lists, should keep each name once', () => {
    expect(parseSkillSettingsUpdate({ enabledSkills: ['plan', 'plan'], pinnedSkills: ['plan'] })).toEqual({
      ok: true,
      value: { enabledSkills: ['plan'], pinnedSkills: ['plan'] },
    });
  });

  it('given a malformed name, should refuse the write', () => {
    const result = parseSkillSettingsUpdate({ enabledSkills: ['Not A Name'] });

    expect(result).toEqual({ ok: false, error: 'enabledSkills has invalid skill names: Not A Name' });
  });

  it('given a non-list, should refuse the write', () => {
    expect(parseSkillSettingsUpdate({ pinnedSkills: 'plan' }).ok).toBe(false);
    expect(parseSkillSettingsUpdate({ pinnedSkills: null }).ok).toBe(false);
  });

  it('given too many pins, should refuse the write', () => {
    const result = parseSkillSettingsUpdate({ pinnedSkills: ['a', 'b', 'c', 'd', 'e', 'f'] });

    expect(result).toEqual({ ok: false, error: `pinnedSkills may hold at most ${MAX_PINNED_SKILLS} skills` });
  });
});
