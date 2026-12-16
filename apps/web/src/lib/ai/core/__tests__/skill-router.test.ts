import { describe, it, expect, afterEach, vi } from 'vitest';
import type { ModelMessage } from 'ai';
import { BUILTIN_SKILLS } from '@pagespace/lib/commands/command-core';
import { STARTER_SKILLS } from '@pagespace/lib/commands/starter-skills';
import {
  suggestSkills,
  buildSkillSuggestionPrompt,
  routeSkillSuggestions,
  loadedSkillNames,
  skillSuggestionForTurn,
  isSkillSuggestionEnabled,
  MAX_SKILL_SUGGESTIONS,
  type SkillCandidate,
} from '../skill-router';

const BUILTINS: SkillCandidate[] = BUILTIN_SKILLS.map((s) => ({ name: s.trigger, description: s.description }));
const CANDIDATES: SkillCandidate[] = [
  ...BUILTINS,
  ...STARTER_SKILLS.map((s) => ({ name: s.trigger, description: s.description })),
];

const names = (text: string, candidates: SkillCandidate[] = CANDIDATES, exclude?: string[]) =>
  suggestSkills({ userText: text, candidates, exclude }).map((s) => s.name);

describe('suggestSkills', () => {
  it('given chit-chat, should suggest nothing', () => {
    expect(names('hi')).toEqual([]);
    expect(names('keep going')).toEqual([]);
    expect(names('you finish?')).toEqual([]);
    expect(names('What do you think about this?')).toEqual([]);
  });

  it('given a website request, should suggest canvas-websites first', () => {
    expect(names('Build me a landing page for my bakery with a contact form')[0]).toBe('canvas-websites');
  });

  it('given a spreadsheet request, should suggest spreadsheets first', () => {
    expect(names('Make a budget spreadsheet with monthly totals and a formula for the balance')[0]).toBe('spreadsheets');
  });

  it('given a task-list request, should suggest task-management first', () => {
    expect(names('Add these to my todo list and assign the first two tasks to Sam')[0]).toBe('task-management');
  });

  it('given a writing request, should suggest writing-documents first', () => {
    expect(names('Draft a blog post document about our launch')[0]).toBe('writing-documents');
  });

  it('should never suggest more than the cap', () => {
    const result = names('plan a website, a spreadsheet budget, a todo task list and a document draft');
    expect(result.length).toBeLessThanOrEqual(MAX_SKILL_SUGGESTIONS);
  });

  it('given an excluded skill, should not suggest it', () => {
    expect(names('build a landing page website', CANDIDATES, ['canvas-websites'])).not.toContain('canvas-websites');
  });

  it('given an invoked command chip, should not re-suggest that command', () => {
    expect(names('/[canvas-websites](builtin:canvas-websites:command) build a landing page website')).not.toContain(
      'canvas-websites'
    );
  });

  it('given a user command with no curated hints, should route on its name and description', () => {
    const cmd: SkillCandidate = {
      name: 'invoice-chaser',
      description: 'Drafts polite reminder emails for overdue invoices. Use when a client has not paid an invoice.',
    };
    expect(names('chase the overdue invoice from Acme', [...CANDIDATES, cmd])[0]).toBe('invoice-chaser');
  });

  it('given no candidates, should suggest nothing', () => {
    expect(names('build a landing page', [])).toEqual([]);
  });

  it('should be deterministic', () => {
    const text = 'plan the website and the task list';
    expect(names(text)).toEqual(names(text));
  });

  it('given the user is on a CANVAS page and asks for an edit, should suggest canvas-websites', () => {
    const result = suggestSkills({
      userText: 'remove the lists of the 6 pillars',
      candidates: CANDIDATES,
      contextPageType: 'CANVAS',
    }).map((s) => s.name);
    expect(result[0]).toBe('canvas-websites');
  });

  it('given the user is on a page but asks no edit, should not suggest from page type alone', () => {
    expect(
      suggestSkills({ userText: 'what do you think of this?', candidates: CANDIDATES, contextPageType: 'CANVAS' })
    ).toEqual([]);
  });

  it('given a page type whose skill is not a candidate, should suggest nothing for it', () => {
    expect(
      suggestSkills({ userText: 'fix the formatting here', candidates: [], contextPageType: 'SHEET' })
    ).toEqual([]);
  });

  it('given an AI_CHAT page context, should ignore the page type', () => {
    expect(
      suggestSkills({ userText: 'change the greeting', candidates: CANDIDATES, contextPageType: 'AI_CHAT' })
    ).toEqual([]);
  });

  it('should only weigh the start of very long turns', () => {
    const text = 'Summarize the meeting transcript below. ' + 'filler words here. '.repeat(60) + 'spreadsheet canvas website';
    expect(names(text)).toEqual([]);
  });
});

describe('buildSkillSuggestionPrompt', () => {
  it('given no suggestions, should return empty string', () => {
    expect(buildSkillSuggestionPrompt([])).toBe('');
  });

  it('given suggestions, should render one load_skill line', () => {
    expect(buildSkillSuggestionPrompt([BUILTINS[0], BUILTINS[1]])).toBe(
      `Suggested skills: load_skill("${BUILTINS[0].name}"), load_skill("${BUILTINS[1].name}") — likely relevant to this request; load before starting if the work matches.`
    );
  });
});

describe('routeSkillSuggestions', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('given disabled, should return empty string', () => {
    expect(routeSkillSuggestions({ userText: 'build a landing page website', candidates: CANDIDATES, enabled: false })).toBe('');
  });

  it('given enabled and a match, should return the line', () => {
    expect(
      routeSkillSuggestions({ userText: 'build a landing page website', candidates: CANDIDATES, enabled: true })
    ).toContain('load_skill("canvas-websites")');
  });

  it('given malformed input, should fail open with empty string', () => {
    const bad = { userText: 'build a website', candidates: [{ name: null, description: 'x' }] } as unknown as Parameters<
      typeof routeSkillSuggestions
    >[0];
    expect(routeSkillSuggestions({ ...bad, enabled: true })).toBe('');
  });

  it('opt-in flag: off by default, on only when SKILL_SUGGESTIONS_ENABLED is "true"', () => {
    vi.stubEnv('SKILL_SUGGESTIONS_ENABLED', '');
    expect(isSkillSuggestionEnabled()).toBe(false);
    vi.stubEnv('SKILL_SUGGESTIONS_ENABLED', 'false');
    expect(isSkillSuggestionEnabled()).toBe(false);
    vi.stubEnv('SKILL_SUGGESTIONS_ENABLED', 'true');
    expect(isSkillSuggestionEnabled()).toBe(true);
  });

  it('given the flag unset, should return empty string even for a matching turn', () => {
    vi.stubEnv('SKILL_SUGGESTIONS_ENABLED', '');
    expect(routeSkillSuggestions({ userText: 'build a landing page website', candidates: CANDIDATES })).toBe('');
  });
});

describe('loadedSkillNames', () => {
  it('should collect load_skill names from assistant tool calls', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'loading' },
          { type: 'tool-call', toolCallId: '1', toolName: 'load_skill', input: { name: 'spreadsheets' } },
          { type: 'tool-call', toolCallId: '2', toolName: 'read_page', input: { pageId: 'p' } },
        ],
      },
      { role: 'assistant', content: 'plain' },
    ];
    expect(loadedSkillNames(messages)).toEqual(['spreadsheets']);
  });
});

describe('skillSuggestionForTurn', () => {
  const toolNames = ['load_skill', 'create_page', 'replace_lines', 'insert_content', 'read_sheet', 'edit_sheet_cells', 'format_sheet', 'set_conditional_format', 'create_task', 'update_task'];

  it('given an agent without load_skill, should suggest nothing', () => {
    expect(
      skillSuggestionForTurn({ userText: 'build a landing page website', toolNames: ['create_page'], commandCatalog: { searchEntries: [] }, messages: [], enabled: true })
    ).toBe('');
  });

  it('given built-ins and a matching turn, should return the line', () => {
    expect(
      skillSuggestionForTurn({ userText: 'build a landing page website', toolNames, commandCatalog: { searchEntries: [] }, messages: [], enabled: true })
    ).toContain('load_skill("canvas-websites")');
  });

  it('given a user command entry, should consider it', () => {
    expect(
      skillSuggestionForTurn({
        userText: 'chase the overdue invoice from Acme',
        toolNames,
        commandCatalog: { searchEntries: [{ name: 'invoice-chaser', description: 'Drafts reminder emails for overdue invoices.' }] },
        messages: [],
        enabled: true,
      })
    ).toContain('load_skill("invoice-chaser")');
  });

  it('given the skill was already loaded this conversation, should not re-suggest it', () => {
    const messages: ModelMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: '1', toolName: 'load_skill', input: { name: 'canvas-websites' } }],
      },
    ];
    expect(
      skillSuggestionForTurn({ userText: 'build a landing page website', toolNames, commandCatalog: { searchEntries: [] }, messages, enabled: true })
    ).not.toContain('canvas-websites');
  });

  it('given the flag off, should return empty string', () => {
    expect(
      skillSuggestionForTurn({ userText: 'build a landing page website', toolNames, commandCatalog: { searchEntries: [] }, messages: [], enabled: false })
    ).toBe('');
  });
});
