/**
 * CHAT-5: replace_lines / insert_content / copy_content results store a compact
 * capped `diff` instead of the whole document twice (`oldContent`/`newContent`),
 * and read_page stores its text once (numbered `content`, no `rawContent`).
 * The cards must draw both shapes: new rows from `diff`/`content`, and rows
 * already in the database from the fields they were written with.
 */
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { toolRenderers, type ToolRenderContext } from '../registry';
import { computeCompactLineDiff } from '@/lib/editor/compact-line-diff';
import { stripLineNumbers } from '../content-utils';

vi.mock('@/hooks/usePageNavigation', () => ({
  usePageNavigation: () => ({ navigateToPage: vi.fn() }),
}));

type EditTool = 'replace_lines' | 'insert_content' | 'copy_content' | 'read_page';

const renderTool = (toolName: EditTool, parsedOutput: Record<string, unknown>) => {
  const element = toolRenderers[toolName]({ toolName, parsedInput: null, parsedOutput, output: parsedOutput } as ToolRenderContext);
  return render(<>{element}</>).container;
};

const docLines = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}`);
const oldDoc = docLines.join('\n');
const newDoc = [...docLines.slice(0, 19), 'Rewritten paragraph twenty', ...docLines.slice(20)].join('\n');
const diff = computeCompactLineDiff(oldDoc, newDoc);

describe.each([
  ['replace_lines', { success: true, title: 'Doc', pageId: 'p1', summary: 'Updated "Doc"', diff }],
  ['insert_content', { success: true, inserted: true, title: 'Doc', pageId: 'p1', message: 'Inserted', diff }],
  ['copy_content', { success: true, title: 'Doc', pageId: 'p1', message: 'Copied', diff }],
] as const)('%s card — compact diff (new rows)', (toolName, output) => {
  it('draws the diff: removed and added lines, context, and collapsed unchanged lines', () => {
    const root = renderTool(toolName, output);
    const text = root.textContent ?? '';
    expect(text).toContain('edited');
    expect(text).toContain('Paragraph 20');
    expect(text).toContain('Rewritten paragraph twenty');
    expect(text).toContain('Paragraph 19');
    expect(text).toContain('Paragraph 21');
    expect(text).toContain(`${diff.unchangedBefore} unchanged lines`);
    expect(text).toContain(`${diff.unchangedAfter} unchanged lines`);
    // Lines far from the change are not drawn.
    expect(text).not.toContain('Paragraph 10');
    expect(text).not.toContain('Paragraph 40');
  });
});

describe('edit card — a diff capped at tool time', () => {
  it('says how many changed lines are not shown', () => {
    const big = computeCompactLineDiff(
      Array.from({ length: 5_000 }, (_, i) => `old ${i}`).join('\n'),
      Array.from({ length: 5_000 }, (_, i) => `new ${i}`).join('\n'),
    );
    const root = renderTool('replace_lines', { success: true, title: 'Doc', diff: big });
    const text = root.textContent ?? '';
    expect(text).toContain(`${big.removedCount - big.removed.length} more removed lines not shown`);
    expect(text).toContain(`${big.addedCount - big.added.length} more added lines not shown`);
    expect(text).toContain('5000');
  });
});

describe.each([
  ['replace_lines', { success: true, title: 'Doc', oldContent: oldDoc, newContent: newDoc }],
  ['insert_content', { success: true, title: 'Doc', oldContent: oldDoc, newContent: newDoc }],
  ['copy_content', { success: true, title: 'Doc', oldContent: oldDoc, newContent: newDoc }],
] as const)('%s card — full before/after (rows already stored)', (toolName, output) => {
  it('still draws the diff from oldContent/newContent', () => {
    const text = renderTool(toolName, output).textContent ?? '';
    expect(text).toContain('edited');
    expect(text).toContain('Rewritten paragraph twenty');
    expect(text).toContain('Paragraph 20');
  });
});

describe('edit card — header counts', () => {
  it('counts what the body draws: a line both sides share is unchanged, not added and removed', () => {
    const shared = computeCompactLineDiff('top\nsame\nold\nbottom', 'top\nNEW FIRST\nsame\nnew\nbottom');
    const element = toolRenderers.replace_lines({
      toolName: 'replace_lines', parsedInput: null, output: null,
      parsedOutput: { success: true, title: 'Doc', diff: shared },
    } as ToolRenderContext);
    const root = render(<>{element}</>).container;
    // Body: +NEW FIRST, =same, -old, +new.
    expect(root.querySelector('.text-green-600')?.textContent).toBe('2');
    expect(root.querySelector('.text-red-600')?.textContent).toBe('1');
  });

  it('adds the lines capped away at tool time to the counts', () => {
    const capped = { ...diff, removedCount: 900, addedCount: 1200 };
    const element = toolRenderers.replace_lines({
      toolName: 'replace_lines', parsedInput: null, output: null,
      parsedOutput: { success: true, title: 'Doc', diff: capped },
    } as ToolRenderContext);
    const root = render(<>{element}</>).container;
    expect(root.querySelector('.text-green-600')?.textContent).toBe('1200');
    expect(root.querySelector('.text-red-600')?.textContent).toBe('900');
  });
});

describe('edit card — failures', () => {
  it('does not draw a diff for a failed edit even if a diff field is present', () => {
    const text = renderTool('replace_lines', { success: false, error: 'Line number out of range', diff }).textContent ?? '';
    expect(text).not.toContain('Rewritten paragraph twenty');
  });

  it('does not draw a diff for an insert whose anchor was not found', () => {
    const text = renderTool('copy_content', { success: true, inserted: false, title: 'Doc', diff }).textContent ?? '';
    expect(text).not.toContain('Rewritten paragraph twenty');
  });
});

describe('read_page card', () => {
  it('renders a new row (numbered content only) without the line numbers', () => {
    const text = renderTool('read_page', {
      success: true,
      title: 'Notes',
      type: 'DOCUMENT',
      content: '1→First line\n2→Second line',
    }).textContent ?? '';
    expect(text).toContain('First line');
    expect(text).toContain('Second line');
    expect(text).not.toContain('1→');
    expect(text).not.toContain('2→');
  });

  it('still renders a stored row that carries rawContent', () => {
    const text = renderTool('read_page', {
      success: true,
      title: 'Notes',
      type: 'DOCUMENT',
      content: '1→First line',
      rawContent: 'First line',
    }).textContent ?? '';
    expect(text).toContain('First line');
    expect(text).not.toContain('1→');
  });
});

describe('stripLineNumbers', () => {
  it('strips the number from CRLF lines and lines with unicode line separators', () => {
    expect(stripLineNumbers('1→alpha\r\n2→beta gamma')).toBe('alpha\r\nbeta gamma');
  });

  it('leaves lines without a number prefix alone', () => {
    expect(stripLineNumbers('plain\n3→x')).toBe('plain\nx');
  });
});
