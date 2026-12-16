import { describe, it, expect } from 'vitest';
import {
  BUILTIN_SKILLS,
  COMMAND_TRIGGER_MAX_LENGTH,
  isSkillEligible,
} from '@pagespace/lib/commands/command-core';
import { getSkillBody } from '../skill-bodies';
import { SANDBOX_COMPUTE_TOOL_NAMES, SESSION_FAMILY_TOOL_NAMES } from '@/lib/ai/core/tool-filtering';
import { LIST_ENVIRONMENTS_TOOL_NAME } from '@/lib/ai/tools/sandbox-tools';

const skill = (trigger: string) => {
  const found = BUILTIN_SKILLS.find((s) => s.trigger === trigger);
  if (!found) throw new Error(`${trigger} is not registered`);
  return found;
};

describe('self-extension skill registration', () => {
  it('registers both skills as builtins with a "Use when" description', () => {
    for (const trigger of ['build-what-you-lack', 'skill-authoring']) {
      expect(skill(trigger).kind).toBe('skill');
      expect(skill(trigger).description).toContain('Use when');
    }
  });
});

describe('build-what-you-lack', () => {
  const body = getSkillBody('build-what-you-lack')!;

  it('is offered to any agent that can save something, not only compute agents', () => {
    expect(isSkillEligible(skill('build-what-you-lack'), ['create_page', 'load_skill'])).toBe(true);
    expect(isSkillEligible(skill('build-what-you-lack'), ['http_request'])).toBe(true);
    expect(isSkillEligible(skill('build-what-you-lack'), ['read_page', 'list_pages'])).toBe(false);
  });

  it('separates missing from permission, limit and approval before building anything', () => {
    for (const word of ['missing', 'permission', 'limit', 'approval']) expect(body).toContain(`*${word}*`);
  });

  it('forbids writing a missing capability into memory', () => {
    expect(body).toMatch(/Never write a missing capability into Agent Memory/);
  });

  it('maps every route PageSpace gives an agent', () => {
    for (const route of ['http_request', 'list_accounts', 'web_fetch', 'copy_content', 'create_workflow',
      'schedule_wakeup', 'set_task_trigger', 'create_command', 'list_environments', 'spawn_session', 'spawn_shell']) {
      expect(body, route).toContain(route);
    }
    expect(body).toContain('pagespace env connect');
  });

  it('requires testing on real input and saving what worked', () => {
    expect(body).toMatch(/real input/);
    expect(body).toMatch(/CODE page/);
    expect(body).toMatch(/Ask before saving/);
  });

  it('the compute and session tools it names without backticks really exist', () => {
    // These are outside the default registry the body lint checks, so they are
    // written unbackticked; this keeps them from drifting silently.
    const real = new Set([...SANDBOX_COMPUTE_TOOL_NAMES, ...SESSION_FAMILY_TOOL_NAMES, LIST_ENVIRONMENTS_TOOL_NAME]);
    for (const name of ['bash', 'writeFile', 'readFile', 'spawn_shell', 'send_shell', 'read_shell', 'spawn_session', 'list_environments']) {
      expect(real.has(name), name).toBe(true);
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
