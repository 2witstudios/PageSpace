/**
 * The user-path skills (Knowledge, Work/ops and Personal): one quick SOP per
 * goal a person brings, saying which pages, agents, tools, environments and
 * schedules deliver it end to end, which parts PageSpace lacks, and where to
 * go to code around them.
 *
 * The generic checks in skill-bodies.test.ts and compute-skill-bodies.test.ts
 * already run over these bodies (every backticked tool exists, every call
 * example matches the real schema). This file pins what makes a PATH skill:
 * a short SOP (150-300 words), a classifier-label description that leads with
 * the trigger, no router examples, a gaps
 * section that points at code-your-own-tools instead of repeating it, and the
 * recipe facts each path must carry.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { BUILTIN_SKILLS } from '@pagespace/lib/commands/command-core';
import { getSkillBody } from '../skill-bodies';
import * as CourseOrLearningDriveModule from '../bodies/course-or-learning-drive';
import * as ResearchDriveModule from '../bodies/research-drive';
import * as KnowledgeBaseUpkeepModule from '../bodies/knowledge-base-upkeep';
import * as DocumentsAndFileAnalysisModule from '../bodies/documents-and-file-analysis';
import * as CrmAndLeadsModule from '../bodies/crm-and-leads';
import * as ContentPipelineModule from '../bodies/content-pipeline';
import * as MeetingNotesModule from '../bodies/meeting-notes';
import * as PersonalAdminModule from '../bodies/personal-admin';
import * as EmailModule from '../bodies/email';

const PATH_SKILLS = [
  'course-or-learning-drive',
  'research-drive',
  'knowledge-base-upkeep',
  'documents-and-file-analysis',
  'crm-and-leads',
  'content-pipeline',
  'meeting-notes',
  'personal-admin',
  'email',
];

const bodyOf = (trigger: string): string => {
  const body = getSkillBody(trigger);
  if (!body) throw new Error(`no body for ${trigger}`);
  return body;
};

const wordCount = (text: string): number => text.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;

/** Skill names a body sends the agent to: `load_skill("name")` or the word "skill" after a backticked hyphenated name. */
const referencedSkills = (body: string): string[] => [
  ...new Set([
    ...[...body.matchAll(/load_skill\("([a-z0-9-]+)"\)/g)].map((m) => m[1]),
    ...[...body.matchAll(/`([a-z0-9]+(?:-[a-z0-9]+)+)` skill/g)].map((m) => m[1]),
  ]),
];

describe('path skills: shape', () => {
  it.each(PATH_SKILLS)('%s is a registered builtin skill', (trigger) => {
    expect(BUILTIN_SKILLS.find((s) => s.trigger === trigger), `${trigger} not registered`).toBeDefined();
  });

  it.each(PATH_SKILLS)('%s is a quick SOP of 150-300 words', (trigger) => {
    const words = wordCount(bodyOf(trigger));
    expect(words).toBeGreaterThanOrEqual(150);
    expect(words).toBeLessThanOrEqual(300);
  });

  it.each(PATH_SKILLS)('%s description is a trigger-first classifier label', (trigger) => {
    const { description } = BUILTIN_SKILLS.find((s) => s.trigger === trigger)!;
    expect(description.startsWith('Use when')).toBe(true);
    // A label, not a manual: until the router lands every description rides
    // the in-prompt SKILLS catalog on every step, so keep each one short.
    expect(description.length).toBeLessThanOrEqual(130);
  });

  // No router examples: in the router bake-off, examples lowered set F1 for 2
  // of 3 routers, so path skills are indexed by name and description only.
  // They come back only if a router eval shows synthetic examples help.
  const bodyModules: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
    'course-or-learning-drive': CourseOrLearningDriveModule,
    'research-drive': ResearchDriveModule,
    'knowledge-base-upkeep': KnowledgeBaseUpkeepModule,
    'documents-and-file-analysis': DocumentsAndFileAnalysisModule,
    'crm-and-leads': CrmAndLeadsModule,
    'content-pipeline': ContentPipelineModule,
    'meeting-notes': MeetingNotesModule,
    'personal-admin': PersonalAdminModule,
    'email': EmailModule,
  };
  it.each(PATH_SKILLS)('%s exports no router examples', (trigger) => {
    expect(Object.keys(bodyModules[trigger]).filter((name) => name.endsWith('_EXAMPLES'))).toEqual([]);
  });

  it.each(PATH_SKILLS)('%s names its gaps and points at code-your-own-tools instead of repeating it', (trigger) => {
    const body = bodyOf(trigger);
    expect(body).toContain('## Gaps');
    expect(referencedSkills(body)).toContain('code-your-own-tools');
  });

  it.each(PATH_SKILLS)('%s says nothing another skill already says (no shared sentence of 8+ words)', (trigger) => {
    const sentences = (text: string) =>
      text
        .toLowerCase()
        .split(/(?<=[.!?:])\s+|\n+/)
        .map((s) => s.replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim())
        .filter((s) => s.split(' ').length >= 8);
    const others = new Set(
      BUILTIN_SKILLS.filter((s) => s.trigger !== trigger).flatMap((s) => sentences(getSkillBody(s.trigger) ?? '')),
    );
    expect(sentences(bodyOf(trigger)).filter((s) => others.has(s))).toEqual([]);
  });

  it.each(PATH_SKILLS)('%s only points at skills that exist', (trigger) => {
    const known = new Set(BUILTIN_SKILLS.map((s) => s.trigger));
    const missing = referencedSkills(bodyOf(trigger)).filter((name) => !known.has(name));
    expect(missing, `${trigger} points at unknown skills: ${missing.join(', ')}`).toEqual([]);
  });
});

/** The recipe facts each path must carry (tools, page types, the known gap), not its wording. */
const RECIPE: Record<string, { mentions: (string | RegExp)[] }> = {
  'course-or-learning-drive': {
    mentions: ['FOLDER', 'DOCUMENT', 'CANVAS', '`update_agent_config`', '`create_workflow`', '`notify_user`', /progress/i],
  },
  'research-drive': {
    mentions: ['`web_search`', '`web_fetch`', '`read_page`', '`multi_drive_search`', '`create_workflow`', /cite|source/i],
  },
  'knowledge-base-upkeep': {
    mentions: ['`update_drive_context`', '`glob_search`', '`regex_search`', '`move_page`', '`get_activity`', '`watch`', /confirm|approval|ask/i],
  },
  'documents-and-file-analysis': {
    mentions: ['`read_page`', '`copy_content`', '`replace_lines`', 'new_file_page', /e-?signature/i],
  },
  'crm-and-leads': {
    mentions: ['SHEET', '`http_request`', '`provision_form_target`', '`create_workflow`', /Pending/, /approv/i],
  },
  'content-pipeline': {
    mentions: ['FILE', '`update_agent_config`', /Pending/, '`set_calendar_trigger`', /no .*post(ing)? tool|no tool .*post/i],
  },
  'meeting-notes': {
    mentions: ['Zoom', /action items/i, '`create_task`', '`read_page`', /transcript/i],
  },
  'personal-admin': {
    mentions: ['`create_calendar_event`', '`check_calendar_availability`', '`schedule_wakeup`', '`notify_user`', 'SHEET', /Google/],
  },
  email: {
    mentions: ['`list_accounts`', '`http_request`', 'gmail.googleapis.com', /drafts/, /approv/i],
  },
};

describe('path skills: riteway scenarios', () => {
  // apps/web/ai-evals/<skill-id>/<what-it-checks>.sudo (the eval-harness
  // layout). The skill: import is a tag, not an injection: the agent under test
  // has to find and load the skill itself, so discovery is part of what's measured.
  const evalDir = (trigger: string) => join(process.cwd(), 'ai-evals', trigger);

  it.each(PATH_SKILLS)('%s has 1-2 scenarios tagged with it, each asserting 2-4 behaviours', (trigger) => {
    const files = existsSync(evalDir(trigger)) ? readdirSync(evalDir(trigger)).filter((f) => f.endsWith('.sudo')) : [];
    expect(files.length).toBeGreaterThanOrEqual(1);
    expect(files.length).toBeLessThanOrEqual(2);
    for (const file of files) {
      const text = readFileSync(join(evalDir(trigger), file), 'utf8');
      expect(text.split('\n')[0]).toBe(`import 'skill:${trigger}'`);
      expect(text).toMatch(/userPrompt = """/);
      const assertions = text.match(/^- Given .+, should /gm) ?? [];
      expect(assertions.length).toBeGreaterThanOrEqual(2);
      expect(assertions.length).toBeLessThanOrEqual(4);
    }
  });
});

describe('path skills: recipe facts', () => {
  it.each(PATH_SKILLS)('%s carries its recipe', (trigger) => {
    const body = bodyOf(trigger);
    // A backticked tool also counts when the body shows it as a call example.
    const has = (m: string | RegExp): boolean => {
      if (typeof m !== 'string') return m.test(body);
      const tool = /^`([a-z_]+)`$/.exec(m)?.[1];
      return body.includes(m) || (tool !== undefined && body.includes(`${tool}({`));
    };
    const missing = RECIPE[trigger].mentions.filter((m) => !has(m));
    expect(missing.map(String), `${trigger} is missing recipe facts`).toEqual([]);
  });
});

/**
 * Paths that duplicated an existing skill were folded into it rather than
 * shipped as a second catalog line the agent never picked (A/B on #3144: it
 * loaded automation-scheduling and local-computer instead every time).
 */
describe('path skills folded into existing skills', () => {
  it.each(['automation-pipelines', 'computer-ops'])('%s is not a separate skill', (trigger) => {
    expect(BUILTIN_SKILLS.find((s) => s.trigger === trigger)).toBeUndefined();
  });

  it('automation-scheduling carries the pipeline facts: inbound webhooks, per-run cost, no script-only jobs', () => {
    const body = bodyOf('automation-scheduling');
    expect(body).toMatch(/Incoming Webhook/);
    expect(body).toMatch(/model credits/);
    expect(body).toMatch(/stop early/);
    expect(body).toMatch(/script-only/);
  });

  it('local-computer carries the ops facts: before/after proof, servers over ssh_exec, no GUI', () => {
    const body = bodyOf('local-computer');
    expect(body).toMatch(/before and after/);
    expect(body).toContain('`ssh_exec`');
    expect(body).toMatch(/60-second/);
    expect(body).toMatch(/No GUI/);
  });
});
