import { describe, it, expect, vi } from 'vitest';
import { parseGeneratedExamples, generateSkillExamples, EXAMPLES_SYSTEM_PROMPT } from '../skill-examples';

describe('parseGeneratedExamples', () => {
  it('takes one request per line, stripping bullets, numbers and quotes', () => {
    expect(
      parseGeneratedExamples('1. "draft the release notes"\n- can you write up what shipped this week\n* changelog for v2 pls\n'),
    ).toEqual(['draft the release notes', 'can you write up what shipped this week', 'changelog for v2 pls']);
  });

  it('drops blanks, duplicates, overlong lines and preamble, and keeps at most five', () => {
    const text = [
      'Here are some examples:',
      'a one',
      'a one',
      '',
      'x'.repeat(300),
      'b two',
      'c three',
      'd four',
      'e five',
      'f six',
    ].join('\n');
    expect(parseGeneratedExamples(text)).toEqual(['a one', 'b two', 'c three', 'd four', 'e five']);
  });

  it('returns [] when fewer than three usable requests came back', () => {
    expect(parseGeneratedExamples('only one\nand two')).toEqual([]);
  });
});

describe('generateSkillExamples', () => {
  it('asks for real-sounding requests from the description and the start of the body', async () => {
    const generate = vi.fn(async () => 'write the notes\nwhat shipped this week?\nchangelog pls');
    const examples = await generateSkillExamples(
      { trigger: 'release-notes', description: 'Drafts release notes.', body: 'Step 1. ' + 'y'.repeat(5000) },
      generate,
    );
    expect(examples).toEqual(['write the notes', 'what shipped this week?', 'changelog pls']);
    const [system, prompt] = generate.mock.calls[0] as unknown as [string, string];
    expect(system).toBe(EXAMPLES_SYSTEM_PROMPT);
    expect(prompt).toContain('release-notes');
    expect(prompt).toContain('Drafts release notes.');
    expect(prompt.length).toBeLessThan(3_000);
  });

  it('returns [] instead of throwing when generation fails', async () => {
    expect(await generateSkillExamples({ trigger: 't', description: 'd', body: '' }, async () => { throw new Error('x'); })).toEqual([]);
  });
});
