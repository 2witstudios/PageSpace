import { describe, it, expect } from 'vitest';
import { BUILTIN_SKILLS } from '@pagespace/lib/commands/command-core';
import { getSkillBody } from '../skill-bodies';
import { listEligibleSkills } from '@/lib/ai/core/skill-catalog';

/**
 * The core skills: the world model of what PageSpace gives an agent, plus the
 * tool-mechanics SOPs an audit of 556 real agent conversations found agents
 * getting wrong (deferred-tool calls without a schema, false "I can't",
 * unverified "done", clobbered page edits, "not found" after one search).
 */
const CORE_SKILLS = [
  'pagespace-world-model',
  'deferred-tool-calling',
  'check-before-refusing',
  'verify-before-done',
  'safe-page-editing',
  'find-anything',
] as const;

/** A plain page agent with no sandbox: the most common configuration. */
const PLAIN_AGENT_TOOLS = [
  'load_skill',
  'list_drives',
  'list_pages',
  'read_page',
  'create_page',
  'replace_lines',
  'insert_content',
  'regex_search',
  'glob_search',
  'multi_drive_search',
];

const BUILTIN_TRIGGERS = new Set(BUILTIN_SKILLS.map((s) => s.trigger));

/** Skill names a body tells the agent to load: load_skill("name"). */
function referencedSkills(body: string): string[] {
  return [...body.matchAll(/load_skill\("([a-z0-9-]+)"\)/g)].map((m) => m[1]);
}

describe('core skills', () => {
  it.each(CORE_SKILLS)('%s is a registered builtin skill with a body', (trigger) => {
    expect(BUILTIN_TRIGGERS.has(trigger), `${trigger} missing from BUILTIN_COMMANDS`).toBe(true);
    expect(getSkillBody(trigger)).toBeTruthy();
  });

  it('every core skill is offered to a plain page agent', () => {
    const names = listEligibleSkills(PLAIN_AGENT_TOOLS).map((s) => s.name);
    for (const trigger of CORE_SKILLS) expect(names, trigger).toContain(trigger);
  });

  it('no core skill is offered without load_skill (catalog must stay actionable)', () => {
    const names = listEligibleSkills(PLAIN_AGENT_TOOLS.filter((t) => t !== 'load_skill'));
    expect(names).toEqual([]);
  });

  it.each(CORE_SKILLS)('%s description stays short: it rides every system prompt', (trigger) => {
    const skill = BUILTIN_SKILLS.find((s) => s.trigger === trigger)!;
    // Built-in descriptions are the catalog's standing cost on every turn.
    expect(skill.description.length).toBeLessThanOrEqual(420);
    // Trigger formula: what it does + when to use it.
    expect(skill.description).toMatch(/Use (when|before|whenever|after|at)/);
  });

  it.each(CORE_SKILLS)('%s body stays tight (an SOP, not a manual)', (trigger) => {
    expect(getSkillBody(trigger)!.length).toBeLessThan(9_000);
  });

  it.each(BUILTIN_SKILLS.map((s) => s.trigger))(
    '%s body only points at skills that exist',
    (trigger) => {
      const missing = referencedSkills(getSkillBody(trigger)!).filter((n) => !BUILTIN_TRIGGERS.has(n));
      expect(missing, `${trigger} points at unknown skills: ${missing.join(', ')}`).toEqual([]);
    },
  );

  describe('pagespace-world-model', () => {
    const body = () => getSkillBody('pagespace-world-model')!;

    it.each([
      'drive',
      'TASK_LIST',
      'CHANNEL',
      'AI_CHAT',
      'CANVAS',
      'sandbox',
      'computer',
      'integration',
      'schedule',
      'publish',
      'create_command',
    ])('covers %s', (term) => {
      expect(body().toLowerCase()).toContain(term.toLowerCase());
    });

    it('tells the agent to build what is missing and save it for reuse', () => {
      expect(body()).toMatch(/build it/i);
      expect(body()).toContain('`create_command`');
    });

    it('points at the mechanics skills', () => {
      const refs = new Set(referencedSkills(body()));
      for (const trigger of CORE_SKILLS.filter((t) => t !== 'pagespace-world-model')) {
        expect(refs.has(trigger), trigger).toBe(true);
      }
    });
  });

  describe('deferred-tool-calling', () => {
    const body = () => getSkillBody('deferred-tool-calling')!;

    it('teaches select-before-first-use and the execute_tool envelope', () => {
      expect(body()).toContain('tool_search("select:');
      expect(body()).toContain('"tool_name"');
      expect(body()).toContain('"parameters"');
    });

    it('forbids routing tool_search through execute_tool', () => {
      expect(body()).toMatch(/never.*tool_search.*through.*execute_tool/is);
    });
  });

  describe('check-before-refusing', () => {
    it('forbids writing negative capability facts to memory', () => {
      expect(getSkillBody('check-before-refusing')!).toMatch(/Agent Memory/);
    });
  });

  describe('find-anything', () => {
    it('covers trash and restore', () => {
      const body = getSkillBody('find-anything')!;
      expect(body).toContain('`list_trash`');
      expect(body).toContain('`restore_page`');
    });
  });
});
