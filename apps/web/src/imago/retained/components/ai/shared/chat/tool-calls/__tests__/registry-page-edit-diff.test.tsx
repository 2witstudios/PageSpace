// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { toolRenderers, type ToolRenderContext } from '../registry';
import { isCompactLineDiff, type CompactLineDiff } from '../RichDiffRenderer';

vi.mock('@/imago/retained/hooks/usePageNavigation', () => ({
  usePageNavigation: () => ({ navigateToPage: vi.fn() }),
}));

/**
 * CHAT-5: page-edit results now store a compact capped `diff` instead of the
 * whole document twice. Imago renders the same tool results from the same
 * server, so its cards must draw the diff from `diff` — not fall back to the
 * action summary — and still draw rows stored with oldContent/newContent.
 */

// The shape apps/web's computeCompactLineDiff builds for a 40-line document
// whose line 20 was rewritten.
const diff: CompactLineDiff = {
  startLine: 17,
  unchangedBefore: 16,
  before: ['Paragraph 17', 'Paragraph 18', 'Paragraph 19'],
  removed: ['Paragraph 20'],
  added: ['Rewritten paragraph twenty'],
  after: ['Paragraph 21', 'Paragraph 22', 'Paragraph 23'],
  unchangedAfter: 17,
  removedCount: 1,
  addedCount: 1,
  oldLineCount: 40,
  newLineCount: 40,
};

type EditTool = 'replace_lines' | 'insert_content' | 'copy_content';

const renderTool = (toolName: EditTool, parsedOutput: Record<string, unknown>) => {
  const element = toolRenderers[toolName]({ toolName, parsedInput: null, parsedOutput, output: parsedOutput } as ToolRenderContext);
  return render(<>{element}</>).container.textContent ?? '';
};

describe.each([
  ['replace_lines', { success: true, title: 'Doc', pageId: 'p1', summary: 'Updated "Doc"', diff }],
  ['insert_content', { success: true, inserted: true, title: 'Doc', pageId: 'p1', message: 'Inserted', diff }],
  ['copy_content', { success: true, title: 'Doc', pageId: 'p1', message: 'Copied', diff }],
] as const)('Imago %s card — compact diff', (toolName, output) => {
  it('draws the diff, not the action summary', () => {
    const text = renderTool(toolName, output);
    expect(text).toContain('edited');
    expect(text).toContain('Paragraph 20');
    expect(text).toContain('Rewritten paragraph twenty');
    expect(text).toContain('Paragraph 19');
    expect(text).toContain('16 unchanged lines');
    expect(text).toContain('17 unchanged lines');
  });
});

describe.each([
  ['replace_lines', { success: true, title: 'Doc', oldContent: 'a\nold\nc', newContent: 'a\nnew\nc' }],
  ['insert_content', { success: true, title: 'Doc', oldContent: 'a\nold\nc', newContent: 'a\nnew\nc' }],
  ['copy_content', { success: true, title: 'Doc', oldContent: 'a\nold\nc', newContent: 'a\nnew\nc' }],
] as const)('Imago %s card — rows stored with oldContent/newContent', (toolName, output) => {
  it('still draws the diff', () => {
    const text = renderTool(toolName, output);
    expect(text).toContain('edited');
    expect(text).toContain('old');
    expect(text).toContain('new');
  });
});

describe('Imago edit card — a capped diff', () => {
  it('says how many changed lines are not shown', () => {
    const text = renderTool('replace_lines', {
      success: true,
      title: 'Doc',
      diff: { ...diff, removedCount: 900, addedCount: 1200 },
    });
    expect(text).toContain('899 more removed lines not shown');
    expect(text).toContain('1199 more added lines not shown');
  });

  it('does not draw a diff for a failed edit', () => {
    expect(renderTool('replace_lines', { success: false, error: 'Line number out of range', diff })).not.toContain(
      'Rewritten paragraph twenty',
    );
  });
});

describe('isCompactLineDiff (Imago)', () => {
  it('accepts the server shape and rejects others', () => {
    expect(isCompactLineDiff(diff)).toBe(true);
    expect(isCompactLineDiff({ ...diff, added: [1] })).toBe(false);
    expect(isCompactLineDiff(null)).toBe(false);
  });
});

describe('Imago read_page card (CHAT-5: numbered content only, no rawContent)', () => {
  const renderRead = (parsedOutput: Record<string, unknown>) => {
    const element = toolRenderers.read_page({ toolName: 'read_page', parsedInput: null, parsedOutput, output: parsedOutput } as ToolRenderContext);
    return render(<>{element}</>).container.textContent ?? '';
  };

  it('strips the line numbers from every line, CRLF and U+2028 lines included', () => {
    const text = renderRead({ success: true, title: 'Notes', type: 'DOCUMENT', content: '1→alpha\r\n2→beta\u2028gamma\n3→delta' });
    expect(text).toContain('alpha');
    expect(text).toContain('delta');
    expect(text).not.toMatch(/\d→/);
  });

  it('strips each number once: a line whose own text starts with "N→" keeps it', () => {
    const text = renderRead({ success: true, title: 'Notes', type: 'DOCUMENT', content: '1→7→ seven arrows' });
    expect(text).toContain('7→ seven arrows');
  });

  it('still renders a stored row that carries rawContent', () => {
    const text = renderRead({ success: true, title: 'Notes', type: 'DOCUMENT', content: '1→First', rawContent: 'First' });
    expect(text).toContain('First');
    expect(text).not.toContain('1→');
  });

  it('keeps a sheet row table numbered', () => {
    const text = renderRead({ success: true, title: 'Sheet', type: 'SHEET', content: 'columns→A\n5→five' });
    expect(text).toContain('5→five');
  });
});
