// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { computeFileDiff } from '@pagespace/lib/utils/compact-line-diff';
import { CompactToolCallRenderer } from '../CompactToolCallRenderer';
import { ToolCallRenderer } from '../ToolCallRenderer';

vi.mock('@/imago/retained/hooks/usePageNavigation', () => ({ usePageNavigation: () => ({ navigateToPage: vi.fn() }) }));

const part = (toolName: string, input: object, output: object) => ({ type: `tool-${toolName}`, toolName, toolCallId: 'c', state: 'output-available' as const, input, output });
const title = (...call: Parameters<typeof part>) => render(<CompactToolCallRenderer part={part(...call)} />).container;

describe('a compact tool call title', () => {
  it('counts only the lines that changed, not the ones between two edits', () => {
    const diff = computeFileDiff('a\nb\nc\nd\ne\n', 'A\nb\nc\nd\nE\n');
    expect(diff.addedCount).toBe(5);
    expect(title('writeFile', { path: 'x', content: '' }, { success: true, created: false, diff }).textContent).toContain('+2 −2');
  });

  it('counts the lines of a new file', () => {
    expect(title('writeFile', { path: 'x', content: 'a\nb\n' }, { success: true, created: true }).textContent).toContain('+2');
  });

  it('does not call a changed final newline no change', () => {
    expect(title('writeFile', { path: 'x', content: 'a\n' }, { success: true, created: false, diff: computeFileDiff('a', 'a\n') }).textContent).not.toContain('No change');
  });

  it.each([
    ['read_page', { title: 'password=hunter2' }], ['create_page', { name: 'password=hunter2' }], ['rename_page', { currentTitle: 'password=hunter2' }], ['rename_drive', { currentName: 'password=hunter2' }],
    ['git_clone', { repo: 'https://me:hunter2@x.dev/a' }], ['send_channel_message', { channel: 'token=hunter2', content: 'password=hunter2' }], ['bash', { command: 'TOKEN=hunter2 ls' }], ['web_fetch', { url: 'https://x.dev/?token=hunter2' }],
  ])('%s hides a secret in its title and summary', (toolName, input) => {
    const compact = title(toolName, input, { success: true, message: 'password=hunter2' });
    expect(compact.innerHTML).not.toContain('hunter2');
    const full = render(<ToolCallRenderer part={part(toolName, input, { success: true })} />).container;
    expect(full.querySelector('button')?.innerHTML ?? '').not.toContain('hunter2');
  });

  it('trims a long command', () => {
    expect(title('bash', { command: 'x'.repeat(90) }, { success: true, exitCode: 0 }).textContent).toContain(`${'x'.repeat(30)}...`);
  });

  it('says when a write changed nothing', () => {
    expect(title('writeFile', { path: 'x', content: 'a' }, { success: true, created: false, diff: computeFileDiff('a', 'a') }).textContent).toContain('No change');
  });

  it.each([
    ['git_push', { success: true, exitCode: 1, stdout: '', stderr: 'rejected' }, 'Exit code 1'],
    ['writeFile', { success: false, error: 'outside the sandbox' }, 'Failed'],
    ['bash', { error: 'You cannot use this tool here.' }, 'Failed'],
  ])('%s that did not work is not shown as a success', (toolName, output, words) => {
    const compact = title(toolName, { path: 'x' }, output);
    expect(compact.textContent).toContain(words);
    expect(compact.querySelector('.text-green-500')).toBeNull();
    const full = render(<ToolCallRenderer part={part(toolName, { path: 'x' }, output)} />).container;
    const worked = render(<ToolCallRenderer part={part(toolName, { path: 'x' }, { success: true, exitCode: 0 })} />).container;
    expect(full.querySelector('button svg')?.getAttribute('class')).not.toBe(worked.querySelector('button svg')?.getAttribute('class'));
  });
});
