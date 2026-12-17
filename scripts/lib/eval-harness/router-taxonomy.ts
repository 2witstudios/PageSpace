/**
 * The label space for the router eval: the ~20 planned skills (plan §2) plus
 * `none`. These one-line definitions are a LABELING GUIDE, written from the
 * plan's intent so two labelers draw the same lines. They are not the skills'
 * descriptions (those are owned by the skill lanes and are what the router
 * indexes); a skill lane that changes a skill's scope should update its
 * definition here so the labels keep meaning the same thing.
 */

export type SkillKind = 'builtin' | 'user';

export interface TaxonomySkill {
  id: string;
  group: 'foundation' | 'building' | 'knowledge' | 'work-ops' | 'personal' | 'mechanics';
  kind: SkillKind;
  /** When a turn needs this skill. */
  definition: string;
}

export const NONE = 'none';

export const ROUTER_TAXONOMY: readonly TaxonomySkill[] = [
  { id: 'code-your-own-tools', group: 'foundation', kind: 'builtin', definition: 'The agent should write, run or save its own script/tool in a sandbox or the user\'s computer to get something done that no built-in tool does (scraping, data processing, file conversion, a reusable command), including long-running jobs and persistent environments.' },
  { id: 'build-an-app', group: 'building', kind: 'builtin', definition: 'Building, running, fixing or shipping a software application or codebase: repos, git/GitHub, dev servers, tests, PRs, multi-agent coding work.' },
  { id: 'website-or-form', group: 'building', kind: 'builtin', definition: 'Making a website, landing page, interactive page or form (CANVAS HTML/CSS/JS), publishing it, collecting submissions into a sheet.' },
  { id: 'dashboard-and-reports', group: 'building', kind: 'builtin', definition: 'A dashboard, recurring report or metrics view built from data (sheets, APIs), refreshed on a schedule.' },
  { id: 'custom-agent', group: 'building', kind: 'builtin', definition: 'Creating or configuring an AI agent / custom GPT / agent team: its prompt, tools, model, memory, scope, multi-agent channels or handoffs.' },
  { id: 'course-or-learning-drive', group: 'knowledge', kind: 'builtin', definition: 'Teaching or learning a topic: lessons, quizzes, tutors, curricula, spaced practice, a drive that teaches.' },
  { id: 'research-drive', group: 'knowledge', kind: 'builtin', definition: 'Researching a topic on the web or in documents and collecting findings, including recurring research reports and competitor/market monitoring.' },
  { id: 'knowledge-base-upkeep', group: 'knowledge', kind: 'builtin', definition: 'Organizing, restructuring, updating or keeping a body of documents/pages current: moving, merging, cleaning up, drive context, keeping docs in sync with a repo.' },
  { id: 'documents-and-file-analysis', group: 'knowledge', kind: 'builtin', definition: 'Reading, extracting from, converting or analyzing uploaded files (PDFs, images, spreadsheets, transcripts) or long documents.' },
  { id: 'crm-and-leads', group: 'work-ops', kind: 'builtin', definition: 'Tracking contacts, leads, deals or a sales pipeline; enriching, qualifying or outreach to prospects.' },
  { id: 'content-pipeline', group: 'work-ops', kind: 'builtin', definition: 'Producing marketing or editorial content at volume: blog posts, social posts, newsletters, repurposing transcripts, editorial calendars, review queues.' },
  { id: 'automation-pipelines', group: 'work-ops', kind: 'builtin', definition: 'Making something happen automatically or on a schedule: workflows, cron, triggers, watches, webhooks, integrations between services.' },
  { id: 'meeting-notes', group: 'work-ops', kind: 'builtin', definition: 'Meeting transcripts, summaries and action items (e.g. from Zoom).' },
  { id: 'computer-ops', group: 'work-ops', kind: 'builtin', definition: 'Operating the user\'s own computer or a server: connected local environments, shell commands there, SSH, approvals.' },
  { id: 'personal-admin', group: 'personal', kind: 'builtin', definition: 'Personal assistant work: calendar, reminders, scheduling, personal tasks, finances, budgets.' },
  { id: 'email', group: 'personal', kind: 'builtin', definition: 'Reading, drafting, sending or triaging email.' },
  { id: 'tool-calling', group: 'mechanics', kind: 'builtin', definition: 'The turn hinges on HOW to call PageSpace tools correctly: discovering a tool, its exact parameters, recovering from tool errors, or the user complaining that a tool call failed / the agent claimed it lacks a tool.' },
  { id: 'page-editing', group: 'mechanics', kind: 'builtin', definition: 'Writing or editing page content safely: creating documents, editing specific lines/sections, spreadsheets cells, avoiding duplicates and clobbering.' },
  { id: 'verify-before-done', group: 'mechanics', kind: 'builtin', definition: 'The user is checking or disputing whether work was actually done ("did you actually save it?", "it is not there", "you said done but"), or a multi-step deliverable must be verified before claiming completion.' },
  { id: 'find-anything', group: 'mechanics', kind: 'builtin', definition: 'Finding a page, file, drive, agent or piece of information in the workspace (search, navigation, trash/restore).' },
];

export const SKILL_IDS: readonly string[] = ROUTER_TAXONOMY.map((s) => s.id);
export const LABEL_IDS: readonly string[] = [...SKILL_IDS, NONE];

export function labelingGuide(): string {
  return [
    'Labels (choose every skill whose playbook would materially help the assistant handle THIS turn; usually zero, sometimes one, rarely more than two):',
    ...ROUTER_TAXONOMY.map((s) => `- ${s.id}: ${s.definition}`),
    `- ${NONE}: no playbook is needed — small talk, a simple question the assistant can answer directly, a plain continuation ("yes", "go ahead", "thanks"), or content work the assistant does without any PageSpace-specific procedure.`,
  ].join('\n');
}
