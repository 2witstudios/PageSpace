import { describe, it, expect } from 'vitest';
import {
  BUILTIN_SKILLS,
  COMMAND_TRIGGER_MAX_LENGTH,
  isSkillEligible,
} from '@pagespace/lib/commands/command-core';
import { getSkillBody } from '../skill-bodies';

const skill = (trigger: string) => {
  const found = BUILTIN_SKILLS.find((s) => s.trigger === trigger);
  if (!found) throw new Error(`${trigger} is not registered`);
  return found;
};

describe('self-extension skill registration', () => {
  it('registers both skills as builtins with a "Use when" description', () => {
    for (const trigger of ['code-your-own-tools', 'skill-authoring']) {
      expect(skill(trigger).kind).toBe('skill');
      expect(skill(trigger).description).toContain('Use when');
    }
  });
});

describe('skill-authoring', () => {
  const body = getSkillBody('skill-authoring')!;

  it('is offered only to agents that can register and update commands', () => {
    expect(isSkillEligible(skill('skill-authoring'), ['create_command'])).toBe(true);
    expect(isSkillEligible(skill('skill-authoring'), ['create_page', 'replace_lines'])).toBe(false);
  });

  it('asks the user first and defaults to personal scope', () => {
    expect(body).toMatch(/Ask before saving/);
    expect(body).toMatch(/Personal by default/);
    expect(body).toMatch(/drive owner or admin/);
  });

  it('has a do-not-capture list (one-offs, unsolved failures, negative tool claims, secrets)', () => {
    expect(body).toMatch(/one-off/);
    expect(body).toMatch(/never worked/);
    expect(body).toMatch(/doesn't exist/);
    expect(body).toMatch(/secrets/);
  });

  it('refines by reading first and patching in place, keyed to the SKILL SOURCE note', () => {
    expect(body).toContain('SKILL SOURCE');
    expect(body).toMatch(/Read the page first/);
    expect(body).toMatch(/Patch in place/);
    expect(body).toMatch(/version history/);
  });

  it('never edits built-ins and asks before changing a drive skill', () => {
    expect(body).toMatch(/built-in skill.*can't be edited/i);
    expect(body).toMatch(/drive skill.*ask the user before changing it/i);
  });

  it('states the trigger rules the validator enforces', () => {
    expect(body).toContain(`up to ${COMMAND_TRIGGER_MAX_LENGTH} characters`);
  });

  it('checks the saved skill loads', () => {
    expect(body).toMatch(/Call `load_skill` with the new trigger/);
  });
});
