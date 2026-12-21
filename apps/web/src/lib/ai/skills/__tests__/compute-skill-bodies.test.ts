/**
 * The compute skills: sandbox-environment, github-workflow, local-computer,
 * agent-handoff and automation-scheduling.
 *
 * An audit of 556 real agent conversations found agents failing on the
 * MECHANICS of these surfaces, not on intent: cloning in bash (which has no
 * GitHub credentials), blocking bash on long jobs until it timed out, guessing
 * parameter names, recording "I have no sandbox" after a plan limit, never
 * using a connected computer. Each case below pins a FACT a body has to carry
 * (not its wording, so the bodies stay free to be edited), and the first two
 * blocks check every call example in every skill body against the real tool
 * schemas, because a wrong parameter name in an example is copied verbatim.
 */
import { describe, it, expect } from 'vitest';
import { BUILTIN_SKILLS } from '@pagespace/lib/commands/command-core';
import { getSkillBody } from '../skill-bodies';
import { INTEGRATION_TOOL_NAMES, KNOWN_AGENT_TOOL_NAMES, toolParameterNames } from './agent-tool-registry';

const COMPUTE_SKILLS = [
  'sandbox-environment',
  'github-workflow',
  'local-computer',
  'agent-handoff',
  'automation-scheduling',
] as const;

const bodyOf = (trigger: string): string => {
  const body = getSkillBody(trigger);
  if (!body) throw new Error(`no body for ${trigger}`);
  return body;
};

/**
 * Call examples in a body: `tool_name({ key: value, ... })`. Returns the tool
 * name and the TOP-LEVEL keys only — nested objects (a workflow's
 * `agentTrigger`) are skipped by tracking bracket depth, and quoted strings
 * are skipped whole so a colon inside a value is never read as a key.
 */
function callExamples(body: string): { tool: string; keys: string[]; text: string }[] {
  const out: { tool: string; keys: string[]; text: string }[] = [];
  const start = /\b([a-zA-Z_][a-zA-Z0-9_]*)\(\{/g;
  let match: RegExpExecArray | null;
  while ((match = start.exec(body)) !== null) {
    const keys: string[] = [];
    let depth = 0;
    let i = match.index + match[0].length - 1; // at the opening brace
    let token = '';
    for (; i < body.length; i++) {
      const ch = body[i];
      if (ch === '"' || ch === "'") {
        const close = body.indexOf(ch, i + 1);
        if (close === -1) break;
        i = close;
        token = '';
        continue;
      }
      if (ch === '{' || ch === '[' || ch === '(') depth++;
      else if (ch === '}' || ch === ']' || ch === ')') {
        depth--;
        if (depth === 0) break;
      } else if (depth === 1 && ch === ':' && token.trim()) {
        keys.push(token.trim());
        token = '';
        continue;
      }
      if (depth === 1 && /[A-Za-z0-9_]/.test(ch)) token += ch;
      else if (depth === 1 && ch !== ' ') token = '';
    }
    out.push({ tool: match[1], keys, text: body.slice(match.index, i + 1) });
  }
  return out;
}

describe('every skill body: call examples match the real tool schemas', () => {
  it('the extractor reads top-level keys and skips nested ones', () => {
    const [example] = callExamples('`create_workflow({ driveId: "d", agentTrigger: { agentPageId: "a", prompt: "x: y" }, name: "n" })`');
    expect(example.tool).toBe('create_workflow');
    expect(example.keys).toEqual(['driveId', 'agentTrigger', 'name']);
  });

  it.each(BUILTIN_SKILLS.map((s) => s.trigger))('%s: every example names a real tool and real parameters', (trigger) => {
    const problems = callExamples(bodyOf(trigger)).flatMap(({ tool, keys, text }) => {
      const params = toolParameterNames(tool);
      if (params === null) return [`unknown tool in example: ${text}`];
      return keys.filter((key) => !params.includes(key)).map((key) => `${tool} has no parameter "${key}" (${text})`);
    });
    expect(problems).toEqual([]);
  });

  it.each(BUILTIN_SKILLS.map((s) => s.trigger))('%s: every backticked integration tool name exists', (trigger) => {
    const named = [...bodyOf(trigger).matchAll(/`(int__[a-z0-9_]+)`/g)].map((m) => m[1]);
    const unknown = named.filter((name) => !INTEGRATION_TOOL_NAMES.includes(name));
    expect(unknown).toEqual([]);
  });
});

describe('compute skills are registered and gated on the tools they teach', () => {
  const GATES: Record<(typeof COMPUTE_SKILLS)[number], string[]> = {
    'sandbox-environment': ['bash'],
    'github-workflow': ['git_clone', 'gh_pr_create'],
    'local-computer': ['list_environments', 'request_env_approval'],
    'agent-handoff': ['spawn_session'],
    'automation-scheduling': ['schedule_wakeup', 'watch', 'create_workflow'],
  };

  it.each(COMPUTE_SKILLS)('%s is a builtin skill gated on its tools', (trigger) => {
    const skill = BUILTIN_SKILLS.find((s) => s.trigger === trigger);
    expect(skill, `${trigger} not registered`).toBeDefined();
    for (const tool of GATES[trigger]) {
      expect(skill!.requiredTools, `${trigger} should be offered to an agent holding ${tool}`).toContain(tool);
      expect(KNOWN_AGENT_TOOL_NAMES.has(tool)).toBe(true);
    }
  });

  it.each(COMPUTE_SKILLS)('%s description is a short, trigger-first catalog line', (trigger) => {
    const skill = BUILTIN_SKILLS.find((s) => s.trigger === trigger)!;
    // The catalog rides every step of every turn for agents holding these
    // tools; a GLM replay measured the long #3138 entries as standing cost.
    expect(skill.description.length).toBeLessThanOrEqual(150);
    expect(skill.description).toMatch(/^Use when\b/);
  });

  it.each(['sandbox-environment', 'github-workflow'] as const)(
    '%s description scopes itself out of turns that only mention files or commits',
    (trigger) => {
      // These two over-loaded 9x/6x on page-editing turns that never touched
      // git or the sandbox; the label has to say when NOT to load.
      const skill = BUILTIN_SKILLS.find((s) => s.trigger === trigger)!;
      expect(skill.description).toMatch(/\bNot for\b/);
    },
  );

  it.each(['sandbox-environment', 'github-workflow'] as const)(
    '%s body stays slim: loaded bodies stay in context for every later step',
    (trigger) => {
      expect(bodyOf(trigger).length).toBeLessThan(4_500);
    },
  );
});

describe('sandbox-environment', () => {
  const body = () => bodyOf('sandbox-environment');

  it('teaches what persists: the session sandbox versus a fresh one, and checking before assuming', () => {
    expect(body()).toMatch(/fresh sandbox/i);
    expect(body()).toMatch(/workers? in the same workspace share/i);
    expect(body()).toContain('/workspace');
  });

  it('routes long jobs to a shell or a background job, never a blocking bash with sleep', () => {
    for (const tool of ['`spawn_shell`', '`send_shell`', '`read_shell`', '`kill_shell`']) expect(body()).toContain(tool);
    expect(body()).toMatch(/nohup/);
    expect(body()).toContain('timeoutMs');
    expect(body()).toMatch(/200 ?s/);
    expect(body()).toMatch(/DONE_\$\?/);
  });

  it('has a triage ladder in the right order', () => {
    const ladder = body().slice(body().indexOf('## Triage ladder'));
    const order = ['`bash`', '`readFile`', '`spawn_shell`', '`list_environments`', '`spawn_session`'].map((t) => ladder.indexOf(t));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('tells limits apart', () => {
    expect(body()).toContain('session_limit_reached');
    expect(body()).toContain('concurrency_limit');
  });

  it('leaves writing and saving tools to code-your-own-tools', () => {
    expect(body()).toContain('load_skill("code-your-own-tools")');
  });

  it('sends GitHub work to the git tools', () => {
    expect(body()).toContain('github_over_bash');
    expect(body()).toContain('github-workflow');
  });
});

describe('github-workflow', () => {
  const body = () => bodyOf('github-workflow');

  it('says bash has no GitHub credentials and the git_*/gh_* tools do', () => {
    expect(body()).toMatch(/bash[^\n]*no GitHub credentials/i);
    expect(body()).toContain('`git_clone`');
    expect(body()).toContain('`git_push`');
  });

  it('reviews a PR from the server-side diff, not a tip-to-tip local diff', () => {
    expect(body()).toContain('`gh_pr_diff`');
    expect(body()).toMatch(/three-dot|merge-base/);
  });

  it('branches before committing and never pushes to the default branch', () => {
    const checkout = body().indexOf('git_checkout({');
    const commit = body().indexOf('git_commit({');
    expect(checkout).toBeGreaterThan(0);
    expect(commit).toBeGreaterThan(checkout);
    expect(body()).toMatch(/never commit (to|on) (the default branch|main|master)/i);
  });

  it('follows the repo\'s own rules and discovers repos instead of asking', () => {
    expect(body()).toMatch(/CLAUDE\.md|AGENTS\.md/);
    expect(body()).toContain('`gh_repo_list`');
    expect(body()).toContain('`int__github__list_repos`');
  });
});

describe('local-computer', () => {
  const body = () => bodyOf('local-computer');

  it('explains finding the machine and addressing it by a copied id', () => {
    expect(body()).toContain('`list_environments`');
    expect(body()).toMatch(/copy/i);
    expect(body()).toContain('environmentId');
  });

  it('teaches the approval pause exactly: challengeId + envId, then stop', () => {
    expect(body()).toContain('local_approval_required');
    expect(body()).toContain('request_env_approval({');
    expect(body()).toMatch(/STOP/);
    expect(body()).toMatch(/do not retry/i);
  });

  it('handles paused, disconnected and policy refusals without retry loops', () => {
    expect(body()).toMatch(/paused/i);
    expect(body()).toContain('local_not_connected');
    expect(body()).toContain('local_machine_denied');
    expect(body()).toContain('pagespace env connect');
  });

  it('tells the person how to connect a computer', () => {
    expect(body()).toContain('pagespace env enroll');
    expect(body()).toMatch(/PageSpace Desktop/);
  });

  it('warns there is no /workspace directory on the person\'s computer', () => {
    expect(body()).toMatch(/no `?\/workspace`? (directory|folder)/i);
  });
});

describe('agent-handoff', () => {
  const body = () => bodyOf('agent-handoff');

  it('covers the whole session family', () => {
    for (const tool of ['list_sessions', 'spawn_session', 'send_session', 'read_session', 'kill_session']) {
      expect(body()).toContain(`\`${tool}\``);
    }
  });

  it('checks the target agent can do the job before handing it over', () => {
    expect(body()).toMatch(/list_agents\(\{[^)]*includeTools: true/);
  });

  it('explains fire-and-forget versus wait, and isolation for parallel checkouts', () => {
    expect(body()).toContain('wait: true');
    expect(body()).toMatch(/sandbox: "new"/);
  });

  it('treats what another agent returns as untrusted data', () => {
    expect(body()).toMatch(/untrusted/i);
  });
});

describe('automation-scheduling', () => {
  const body = () => bodyOf('automation-scheduling');

  it('names every scheduling surface', () => {
    for (const tool of ['schedule_wakeup', 'watch', 'create_workflow', 'set_task_trigger', 'set_calendar_trigger', 'list_wakeups', 'cancel_wakeup']) {
      expect(body()).toContain(`\`${tool}\``);
    }
  });

  it('carries the limits the schemas enforce', () => {
    expect(body()).toMatch(/5 minutes/);
    expect(body()).toMatch(/60 seconds/);
    expect(body()).toMatch(/20 pending/);
  });

  it('says a scheduled run starts cold and must carry its own context', () => {
    expect(body()).toMatch(/self-contained/i);
    expect(body()).toMatch(/fresh sandbox/i);
  });
});
