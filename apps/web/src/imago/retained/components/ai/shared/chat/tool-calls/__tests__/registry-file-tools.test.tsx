// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { computeFileDiff } from '@pagespace/lib/utils/compact-line-diff';
import { renderToolContent } from '../registry';

vi.mock('@/imago/retained/hooks/usePageNavigation', () => ({ usePageNavigation: () => ({ navigateToPage: vi.fn() }) }));

type Fields = Record<string, unknown>;

const show = (toolName: string, input: Fields | null, output: Fields) => {
  const { container } = render(<>{renderToolContent({ toolName, parsedInput: input, parsedOutput: output, output })}</>);
  return {
    container,
    text: container.textContent ?? '',
    lines: (type: string) => [...container.querySelectorAll(`[data-diff-line="${type}"]`)].map((row) => row.textContent),
  };
};

const environment = { id: 'env_1', label: 'staging' };

describe('writeFile', () => {
  it('given a file that was there, draws its diff with line numbers', () => {
    const diff = computeFileDiff('one\ntwo\nthree\n', 'one\n# TWO *x*\nthree\n');
    const card = show('writeFile', { path: 'src/a.py', content: 'one\n# TWO *x*\nthree\n' }, { success: true, path: 'src/a.py', bytesWritten: 20, created: false, diff, environment });
    expect(card.text).toContain('src/a.py');
    expect(card.text).toContain('staging');
    expect(card.lines('remove')).toEqual(['2-two']);
    // Code, not markdown.
    expect(card.lines('add')).toEqual(['2+# TWO *x*']);
    expect(card.container.querySelector('h1, em')).toBeNull();
  });

  it('given a new file, shows everything in it as added', () => {
    const card = show('writeFile', { path: 'a.txt', content: 'x\ny\n' }, { success: true, path: 'a.txt', bytesWritten: 4, created: true });
    expect(card.text).toContain('created');
    expect(card.lines('add')).toEqual(['1+x', '2+y']);
  });

  it.each([
    ['a row stored before diffs were', {}],
    ['a file whose old content could not be compared', { created: false }],
  ])('given %s, shows what was written and does not call it added', (_label, more) => {
    const card = show('writeFile', { path: 'a.txt', content: 'x' }, { success: true, path: 'a.txt', bytesWritten: 1, ...more });
    expect(card.text).toContain('There is no comparison with the file before.');
    expect(card.text).toContain('x');
    expect(card.lines('add')).toEqual([]);
  });

  it.each([
    ['writeFile', { path: '.env', content: 'KEY=new' }, { changes: { added: 1, removed: 2 }, created: false }, '1 line added, 2 lines removed.'],
    ['writeFile', { path: '.env', content: 'KEY=new' }, {}, 'not shown here'],
    ['writeFile', { path: '.env', content: 'KEY=new' }, { created: true }, '1 line added, 0 lines removed.'],
    ['editFile', { path: '.env', oldString: 'KEY=hunter2', newString: 'KEY=new' }, {}, '1 line added, 1 line removed.'],
    ['readFile', { path: '.env' }, { content: 'KEY=hunter2' }, 'not shown here'],
    ['readFile', { path: 'config.ts' }, { content: `const KEY = 'ghp_${'a1B2'.repeat(10)}';` }, 'not shown here'],
  ])('%s of a secret file shows none of its content', (toolName, input, more, expected) => {
    const card = show(toolName, input, { success: true, path: '.env', ...more });
    expect(card.text).toContain(input.path);
    expect(card.text).toContain(expected);
    expect(card.text).not.toContain('KEY');
  });

  it('given only the newline at the end changed, says so', () => {
    const card = show('writeFile', { path: 'a.txt', content: 'x\n' }, { success: true, path: 'a.txt', created: false, diff: computeFileDiff('x', 'x\n') });
    expect(card.text).toContain('The newline at the end of the file was added.');
    expect(card.text).toContain('edited');
  });

  it('given the file already said that, says nothing changed', () => {
    const card = show('writeFile', { path: 'a.txt', content: 'x' }, { success: true, path: 'a.txt', bytesWritten: 1, created: false, diff: computeFileDiff('x', 'x') });
    expect(card.text).toContain('Nothing in the file changed.');
    expect(card.text).toContain('unchanged');
    expect(card.text).not.toContain('edited');
  });

  it('given a refusal, shows the error and no diff', () => {
    const card = show('writeFile', { path: '../a', content: 'x' }, { success: false, error: 'That path is outside the sandbox.' });
    expect(card.text).toContain('That path is outside the sandbox.');
    expect(card.text).not.toContain('Updated');
    expect(card.lines('add')).toEqual([]);
  });
});

describe('editFile', () => {
  it('numbers lines below an edit that changed the length of the file', () => {
    const diff = computeFileDiff('a\nb\nc\nd\n', 'a\nB1\nB2\nc\nd\n');
    const card = show('editFile', { path: 'a.txt', oldString: 'b', newString: 'B1\nB2' }, { success: true, path: 'a.txt', replacements: 1, diff });
    expect(card.lines('remove')).toEqual(['2-b']);
    expect(card.lines('add')).toEqual(['2+B1', '3+B2']);
    expect(card.lines('unchanged')).toEqual(['1 a', '4 c', '5 d']);
  });

  it('given a line break added by an edit with no stored diff, draws it', () => {
    const card = show('editFile', { path: 'a.txt', oldString: 'x', newString: 'x\n' }, { success: true, path: 'a.txt', replacements: 1 });
    expect(card.lines('add')).toHaveLength(1);
    expect(card.text).not.toContain('end of the file');
  });

  it('given a row stored before diffs were, draws the fragment without line numbers', () => {
    const card = show('editFile', { path: 'a.txt', oldString: 'old', newString: 'new' }, { success: true, path: 'a.txt', replacements: 1 });
    expect(card.lines('remove')).toEqual(['-old']);
    expect(card.lines('add')).toEqual(['+new']);
  });
});

describe('readFile', () => {
  it('shows the text as it is, and which lines they are', () => {
    const card = show('readFile', { path: 'README.md' }, { success: true, path: 'README.md', content: '# Title <b>', truncated: true, firstLine: 1, lastLine: 1, totalLines: 90, environment });
    expect(card.text).toContain('# Title <b>');
    expect(card.text).toContain('Lines 1–1 of 90 · staging');
  });

  it('shows an image, and only an image type', () => {
    const image = { success: true, type: 'sandbox_image', path: 'a.png', mediaType: 'image/png', message: 'a.png is an image' };
    expect(show('readFile', { path: 'a.png' }, { ...image, imageBase64: 'AAAA' }).container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    expect(show('readFile', { path: 'a.png' }, { ...image, imageOmitted: true }).text).toContain('a.png is an image');
    expect(show('readFile', { path: 'a.svg' }, { ...image, mediaType: 'image/svg+xml', imageBase64: 'AAAA' }).container.querySelector('img')).toBeNull();
  });
});
