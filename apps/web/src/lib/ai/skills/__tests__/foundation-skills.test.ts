/**
 * The foundation skills: code-your-own-tools (the self-extension SOP), the
 * four mechanics SOPs it sits beside (tool-calling, page-editing,
 * verify-before-done, find-anything) and the Building user paths
 * (build-an-app, website-or-form, dashboard-and-reports, custom-agent).
 *
 * Each is a QUICK SOP (150-300 words) found by the skill router: its
 * description is a classifier label (trigger first). These cases pin the shape the router
 * depends on, the facts each body has to carry (not its wording), and the
 * consolidation: the skills they replaced are gone and nothing is said twice.
 */
import { describe, it, expect } from 'vitest';
import { BUILTIN_SKILLS, isSkillEligible } from '@pagespace/lib/commands/command-core';
import { getSkillBody } from '../skill-bodies';

const FOUNDATION_SKILLS = [
  'code-your-own-tools',
  'tool-calling',
  'page-editing',
  'verify-before-done',
  'find-anything',
  'build-an-app',
  'website-or-form',
  'dashboard-and-reports',
  'custom-agent',
] as const;

/** Merged into the skills above; they must not come back. */
const RETIRED_SKILLS = [
  'build-what-you-lack',
  'pagespace-world-model',
  'deferred-tool-calling',
  'check-before-refusing',
  'safe-page-editing',
];

const skill = (trigger: string) => {
  const found = BUILTIN_SKILLS.find((s) => s.trigger === trigger);
  if (!found) throw new Error(`${trigger} is not registered`);
  return found;
};
const body = (trigger: string): string => {
  const text = getSkillBody(trigger);
  if (!text) throw new Error(`no body for ${trigger}`);
  return text;
};
const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

/** Sentences of 8+ words, normalised, for the say-nothing-twice check. */
function sentences(text: string): string[] {
  return text
    .replace(/[`*_#|>]/g, ' ')
    .split(/(?<=[.!?:])\s+|\n+/)
    .map((s) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter((s) => s.split(' ').length >= 8);
}

describe('foundation skills: the shape the router depends on', () => {
  it.each(FOUNDATION_SKILLS)('%s is a registered builtin skill with a body', (trigger) => {
    expect(skill(trigger).kind).toBe('skill');
    expect(getSkillBody(trigger)).toBeTruthy();
  });

  it.each(FOUNDATION_SKILLS)('%s body is a quick SOP: 150-300 words', (trigger) => {
    const count = words(body(trigger));
    expect(count, `${trigger} has ${count} words`).toBeGreaterThanOrEqual(150);
    expect(count, `${trigger} has ${count} words`).toBeLessThanOrEqual(300);
  });

  it.each(FOUNDATION_SKILLS)('%s description is a classifier label: trigger first, short', (trigger) => {
    const { description } = skill(trigger);
    expect(description.startsWith('Use when ')).toBe(true);
    expect(description.length).toBeLessThanOrEqual(300);
  });


  it('says nothing twice: no sentence of 8+ words appears in two foundation bodies', () => {
    const seen = new Map<string, string>();
    const repeats: string[] = [];
    for (const trigger of FOUNDATION_SKILLS) {
      for (const sentence of new Set(sentences(body(trigger)))) {
        const owner = seen.get(sentence);
        if (owner && owner !== trigger) repeats.push(`${owner} + ${trigger}: "${sentence}"`);
        else seen.set(sentence, trigger);
      }
    }
    expect(repeats).toEqual([]);
  });
});

describe('consolidation', () => {
  it.each(RETIRED_SKILLS)('%s is retired: no registry entry and no body', (trigger) => {
    expect(BUILTIN_SKILLS.some((s) => s.trigger === trigger)).toBe(false);
    expect(getSkillBody(trigger)).toBeNull();
  });

  it.each(BUILTIN_SKILLS.map((s) => s.trigger))('%s body never points at a retired skill', (trigger) => {
    for (const retired of RETIRED_SKILLS) expect(body(trigger)).not.toContain(retired);
  });
});

describe('code-your-own-tools', () => {
  const text = () => body('code-your-own-tools');

  it('is offered to any agent with an environment or a way to save a tool', () => {
    for (const tools of [['bash'], ['list_environments'], ['create_page'], ['http_request'], ['create_command']]) {
      expect(isSkillEligible(skill('code-your-own-tools'), tools), tools.join()).toBe(true);
    }
    expect(isSkillEligible(skill('code-your-own-tools'), ['read_page', 'list_pages'])).toBe(false);
  });

  it('names both environments: the cloud sandbox and the user\'s computer', () => {
    expect(text()).toContain('`bash`');
    expect(text()).toContain('`list_environments`');
    expect(text()).toMatch(/sandbox/);
    expect(text()).toMatch(/computer/);
    expect(text()).toContain('environmentId');
  });

  it('runs the loop: write, test on real input, save as a CODE page and a callable tool', () => {
    expect(text()).toMatch(/real input/);
    expect(text()).toMatch(/CODE page/);
    expect(text()).toContain('`copy_content`');
    expect(text()).toContain('`create_tool`');
    expect(text()).toMatch(/input schema/);
    expect(text()).toMatch(/Ask before saving/);
  });

  it('publishes a fix with update_tool, because editing the page alone changes nothing that runs', () => {
    expect(text()).toContain('`update_tool`');
    expect(text()).toContain('republish: true');
  });

  it('keeps a save path for an agent whose allowlist has no create_tool', () => {
    expect(text()).toMatch(/With `create_tool`/);
    expect(text()).toMatch(/without it, note on the page how to run it/);
  });

  it('keeps commands for multi-step procedures, not as the way to save a script', () => {
    expect(text()).toContain('`create_command`');
  });

  it('lets scripts and saved tools call accounts through the relay, never with a key, and says the fallback', () => {
    expect(text()).toContain('`$PAGESPACE_ACCOUNTS_URL`');
    expect(text()).toContain("`create_tool`'s accounts");
    expect(text()).toMatch(/never paste a key/i);
    expect(text()).toMatch(/Refused .*`http_request`.*as a file/);
  });

  it('says what persists and where a saved tool lives', () => {
    expect(text()).toContain('/workspace');
    expect(text()).toMatch(/new conversation|scheduled run/);
    expect(text()).toContain('tool__');
  });

  it('routes long jobs to a shell and authenticated calls through an account', () => {
    expect(text()).toContain('`spawn_shell`');
    expect(text()).toMatch(/120 s/);
    expect(text()).toContain('`http_request`');
    expect(text()).toContain('`list_accounts`');
    expect(text()).toMatch(/never bash/i);
  });

  it('points at the deeper references for each environment', () => {
    expect(text()).toContain('load_skill("sandbox-environment")');
    expect(text()).toContain('load_skill("local-computer")');
  });
});

describe('tool-calling', () => {
  const text = () => body('tool-calling');

  it('teaches select-before-first-use and the execute_tool envelope', () => {
    expect(text()).toContain('tool_search("select:');
    expect(text()).toContain('"tool_name"');
    expect(text()).toContain('"parameters"');
    expect(text()).toMatch(/never.*through execute_tool/i);
  });

  it('reads each error class and changes approach after two identical failures', () => {
    for (const error of ['Invalid parameters', 'Unknown tool', 'Not permitted', 'limit', 'Timeout', 'approval']) {
      expect(text(), error).toContain(error);
    }
    expect(text()).toMatch(/two identical failures/i);
  });

  it('checks real reach before "I can\'t" and never records a negative capability', () => {
    for (const tool of ['`list_accounts`', '`list_environments`', '`list_agents`']) expect(text()).toContain(tool);
    expect(text()).toContain('load_skill("code-your-own-tools")');
    expect(text()).toMatch(/Never write a missing capability to Agent Memory/);
  });

  it('looks ids up instead of asking', () => {
    expect(text()).toMatch(/instead of asking/);
  });

  it('checks capabilities before proposing a plan that depends on them', () => {
    expect(text()).toMatch(/before proposing a plan/i);
  });
});

describe('page-editing', () => {
  const text = () => body('page-editing');

  it('checks for an existing page and creates once', () => {
    expect(text()).toContain('`list_pages`');
    expect(text()).toMatch(/create_page`? once/);
  });

  it('reads fresh, one write per page, and guards replace_lines', () => {
    expect(text()).toContain('`read_page`');
    expect(text()).toMatch(/one write per page/i);
    expect(text()).toContain('endLine');
    expect(text()).toContain('expectedTotalLines');
  });

  it('replaces whole elements on HTML and CANVAS', () => {
    expect(text()).toMatch(/whole elements/);
  });

  it('restores a trashed page before moving it', () => {
    expect(text()).toContain('`restore_page`');
    expect(text()).toContain('`move_page`');
  });
});

describe('verify-before-done', () => {
  const text = () => body('verify-before-done');

  it('reads back, counts successes, cites only returned ids and keeps failing gates open', () => {
    expect(text()).toContain('`read_page`');
    expect(text()).toMatch(/successes, not attempts/);
    expect(text()).toMatch(/tool result/);
    expect(text()).toMatch(/blocked/);
  });

  it('ends with a Done / Not done / Next message', () => {
    for (const line of ['Done:', 'Not done:', 'Next:']) expect(text()).toContain(line);
  });
});

describe('find-anything', () => {
  const text = () => body('find-anything');

  it('climbs the ladder in order: structure, titles, content, every drive, trash', () => {
    const order = ['`list_pages`', '`glob_search`', '`regex_search`', '`multi_drive_search`', '`list_trash`'].map((t) =>
      text().indexOf(t),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text()).toContain('`restore_page`');
  });

  it('asks the user only last, saying what it tried', () => {
    expect(text()).toMatch(/Only then ask the user/);
  });
});

describe('build-an-app', () => {
  const text = () => body('build-an-app');

  it('starts from the sandbox and says how to get one', () => {
    expect(text()).toContain('`bash`');
    expect(text()).toMatch(/sandbox/i);
  });

  it('sends GitHub work to the git tools, branching first', () => {
    expect(text()).toContain('`git_clone`');
    expect(text()).toContain('`git_checkout`');
    expect(text()).toContain('`gh_pr_create`');
    expect(text()).toContain('load_skill("github-workflow")');
  });

  it('runs builds and dev servers in a shell and knows the preview', () => {
    expect(text()).toContain('`spawn_shell`');
    expect(text()).toMatch(/preview/i);
    expect(text()).toMatch(/5173/);
  });

  it('is honest about hosting: no agent tool, with the workarounds', () => {
    expect(text()).toMatch(/no agent tool/i);
    expect(text()).toContain('`ssh_exec`');
  });

  it('plans on a task list and fans out to workers', () => {
    expect(text()).toContain('TASK_LIST');
    expect(text()).toContain('`spawn_session`');
  });
});

describe('website-or-form', () => {
  const text = () => body('website-or-form');

  it('builds on CANVAS pages and points at the canvas reference', () => {
    expect(text()).toContain('CANVAS');
    expect(text()).toContain('load_skill("canvas-websites")');
  });

  it('wires forms to a sheet with provision_form_target', () => {
    expect(text()).toContain('`provision_form_target`');
    expect(text()).toContain('SHEET');
    expect(text()).toMatch(/verbatim/);
  });

  it('says publishing is the user\'s click and the canvas cannot fetch', () => {
    expect(text()).toMatch(/Publish/);
    expect(text()).toMatch(/pagespace\.site/);
    expect(text()).toMatch(/fetch/);
  });
});

describe('dashboard-and-reports', () => {
  const text = () => body('dashboard-and-reports');

  it('keeps data in a SHEET and refreshes a view on a schedule', () => {
    expect(text()).toContain('SHEET');
    expect(text()).toContain('`create_workflow`');
    expect(text()).toMatch(/5 minutes/);
    expect(text()).toContain('instructionPageId');
  });

  it('names the data routes and says the view is a snapshot', () => {
    for (const tool of ['`web_fetch`', '`http_request`']) expect(text()).toContain(tool);
    expect(text()).toMatch(/snapshot/i);
    expect(text()).toMatch(/republish/i);
  });
});

describe('custom-agent', () => {
  const text = () => body('custom-agent');

  it('creates an AI_CHAT page and configures it with update_agent_config', () => {
    expect(text()).toContain('AI_CHAT');
    expect(text()).toContain('`update_agent_config`');
    for (const field of ['systemPrompt', 'enabledTools', 'sandboxEnabled']) expect(text()).toContain(field);
  });

  it('gives it memory, tests it with a real request, and knows accounts are added by a person', () => {
    expect(text()).toContain('Agent Memory');
    expect(text()).toContain('`spawn_session`');
    expect(text()).toMatch(/Accounts settings/);
  });

  it('covers agent teams', () => {
    expect(text()).toContain('CHANNEL');
    expect(text()).toContain('load_skill("agent-handoff")');
  });
});
