import { describe, expect, it } from 'vitest';
import { estimateTokens } from '@pagespace/lib/monitoring/ai-context-calculator';
import {
  buildConsolidatedMemory,
  groundLines,
  isGrounded,
  markdownToHtml,
} from '../dream-memory-policy';

const CORPUS = [
  'Current memory: The team ships releases on Thursdays. Budget page id is p9x2k4m7q1.',
  '[user]: Let\'s move the launch review to Friday and keep the pricing doc in Drafts.',
  '[assistant]: Done — I moved the launch review to Friday.',
  'Workspace activity: update page "Pricing v2"',
].join('\n');

describe('isGrounded', () => {
  it('accepts a line whose words come from the inputs', () => {
    expect(isGrounded('Launch review moved to Friday', CORPUS)).toBe(true);
    expect(isGrounded('Releases ship on Thursdays', CORPUS)).toBe(true);
  });

  it('refuses a line that introduces facts absent from the inputs', () => {
    expect(isGrounded('Owner is allergic to peanuts and lives in Denver', CORPUS)).toBe(false);
  });

  it('refuses an invented identifier or number even when the other words match', () => {
    expect(isGrounded('Budget page id is p9x2k4m7q1', CORPUS)).toBe(true);
    expect(isGrounded('Budget page id is zz99aa88bb', CORPUS)).toBe(false);
    expect(isGrounded('Launch review moved to Friday at 1530', CORPUS)).toBe(false);
  });

  it('refuses a changed short number, version or quantity, and accepts the exact one (review of #3072)', () => {
    const inputs = 'We shipped Pricing v2 with 12 seats on 3 Dec.';
    expect(isGrounded('Pricing v2 shipped with 12 seats', inputs)).toBe(true);
    expect(isGrounded('Pricing v3 shipped with 12 seats', inputs)).toBe(false);
    expect(isGrounded('Pricing v2 shipped with 99 seats', inputs)).toBe(false);
    expect(isGrounded('Pricing v2 shipped on 4 Dec', inputs)).toBe(false);
  });

  it('refuses a changed weekday or month even when the other words match (review of #3072)', () => {
    expect(isGrounded('Launch review moved to Monday', CORPUS)).toBe(false);
    expect(isGrounded('Launch review moved to Friday', CORPUS)).toBe(true);
    expect(isGrounded('Launch review moved to March', CORPUS)).toBe(false);
  });

  it('refuses a negation the inputs do not contain (review of #3072)', () => {
    expect(isGrounded('Launch review was not moved to Friday', CORPUS)).toBe(false);
    expect(isGrounded('Never keep the pricing doc in Drafts', CORPUS)).toBe(false);
    expect(isGrounded('The release is not ready', 'The release is not ready yet.')).toBe(true);
  });

  it('refuses a line with no content words at all', () => {
    expect(isGrounded('- - -', CORPUS)).toBe(false);
  });
});

describe('groundLines', () => {
  it('keeps grounded lines in order and reports what it dropped', () => {
    const result = groundLines(['Launch review moved to Friday', 'Owner has three cats named Zed', 'Pricing doc stays in Drafts'], CORPUS);
    expect(result.kept).toEqual(['Launch review moved to Friday', 'Pricing doc stays in Drafts']);
    expect(result.dropped).toEqual(['Owner has three cats named Zed']);
  });
});

describe('buildConsolidatedMemory', () => {
  it('merges sections, dedupes repeated entries, and drops ungrounded ones', () => {
    const result = buildConsolidatedMemory([
      { heading: 'Conventions', entries: ['Releases ship on Thursdays', 'releases ship on thursdays.', 'Owner prefers tabs over spaces in Rust'] },
      { heading: 'Decisions', entries: ['Launch review moved to Friday'] },
      { heading: 'Empty', entries: ['Completely invented quarterly revenue target'] },
    ], CORPUS);

    expect(result.markdown).toBe([
      '## Conventions',
      '',
      '- Releases ship on Thursdays',
      '',
      '## Decisions',
      '',
      '- Launch review moved to Friday',
    ].join('\n'));
    expect(result.entryCount).toBe(2);
    expect(result.duplicatesRemoved).toBe(1);
    expect(result.ungrounded).toEqual(['Owner prefers tabs over spaces in Rust', 'Completely invented quarterly revenue target']);
  });

  it('stays within the Agent Memory cap, pruning the lowest-priority entries last in the list', () => {
    const corpusWords = Array.from({ length: 400 }, (_, i) => `decision${i} alpha beta gamma delta`).join('\n');
    const entries = Array.from({ length: 400 }, (_, i) => `decision${i} alpha beta gamma delta`);
    const result = buildConsolidatedMemory([{ heading: 'Decisions', entries }], corpusWords, 300);

    expect(estimateTokens(result.markdown)).toBeLessThanOrEqual(300);
    expect(result.markdown).toContain('decision0 ');
    expect(result.markdown).not.toContain('decision399 ');
    expect(result.prunedForCap).toBeGreaterThan(0);
  });

  it('never writes an ungrounded heading, keeping its grounded entries under a neutral one (review of #3072)', () => {
    const result = buildConsolidatedMemory([
      { heading: 'Launch review moved to Monday', entries: ['Launch review moved to Friday'] },
    ], CORPUS);
    expect(result.markdown).toBe('## Notes\n\n- Launch review moved to Friday');
  });

  it('returns empty markdown when nothing survives', () => {
    const result = buildConsolidatedMemory([{ heading: 'X', entries: ['Totally fabricated zebra migration facts'] }], CORPUS);
    expect(result.markdown).toBe('');
    expect(result.entryCount).toBe(0);
  });
});

describe('markdownToHtml', () => {
  it('renders headings, bullets and paragraphs, escaping HTML', () => {
    expect(markdownToHtml('## Notes\n\n- a <b>\n- b & c\n\nPlain line')).toBe(
      '<h2>Notes</h2><ul><li>a &lt;b&gt;</li><li>b &amp; c</li></ul><p>Plain line</p>',
    );
  });
});
