import { describe, it, expect } from 'vitest';
import {
  buildPinnedSkillsSection,
  pinnedSkillsCharBudget,
  PINNED_SKILLS_MAX_CHARS,
} from '../pinned-skills';

const body = (name: string, text: string) => ({ name, text, resources: [] });

describe('pinnedSkillsCharBudget', () => {
  it('given a small context window, should give pins 5% of it', () => {
    expect(pinnedSkillsCharBudget(32_000)).toBe(6_400);
  });

  it('given a huge context window, should cap the budget', () => {
    expect(pinnedSkillsCharBudget(1_000_000)).toBe(PINNED_SKILLS_MAX_CHARS);
  });
});

describe('buildPinnedSkillsSection', () => {
  it('given no pins, should add nothing to the prompt', () => {
    expect(buildPinnedSkillsSection([], { charBudget: 10_000, canLoad: true })).toBe('');
  });

  it('given pins within budget, should load each body whole in pin order', () => {
    const section = buildPinnedSkillsSection(
      [body('plan', 'Write a plan.'), body('spreadsheets', 'Use edit_sheet_cells.')],
      { charBudget: 10_000, canLoad: true }
    );

    expect(section).toContain('PINNED SKILLS:');
    expect(section.indexOf('<skill_instructions name="plan">')).toBeLessThan(
      section.indexOf('<skill_instructions name="spreadsheets">')
    );
    expect(section).toContain('Use edit_sheet_cells.');
    expect(section).not.toContain('not preloaded');
  });

  it('given a pin over the budget, should name it with how to load it instead of its body', () => {
    const section = buildPinnedSkillsSection(
      [body('plan', 'short'), body('huge', 'x'.repeat(5_000))],
      { charBudget: 1_000, canLoad: true }
    );

    expect(section).toContain('short');
    expect(section).not.toContain('x'.repeat(5_000));
    expect(section).toContain('not preloaded (context budget): huge. Call load_skill');
  });

  it('given an agent without load_skill, should not point at it', () => {
    const section = buildPinnedSkillsSection([body('huge', 'x'.repeat(5_000))], { charBudget: 100, canLoad: false });

    expect(section).toContain('not preloaded (context budget): huge.');
    expect(section).not.toContain('load_skill');
  });

  it('given a skill with resources, should list them as unloaded pages', () => {
    const section = buildPinnedSkillsSection(
      [{ name: 'plan', text: 'Plan.', resources: [{ id: 'p1', title: 'Template' }] }],
      { charBudget: 10_000, canLoad: true }
    );

    expect(section).toContain('- "Template" (pageId: p1)');
  });
});
