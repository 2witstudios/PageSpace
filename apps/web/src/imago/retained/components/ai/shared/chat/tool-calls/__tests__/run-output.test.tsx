// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/lib/auth/auth-fetch', async (original) => ({ ...(await original<object>()), post: vi.fn() }));
vi.mock('@/lib/auth/step-up-ceremony', () => ({ runWebauthnStepUp: vi.fn() }));
vi.mock('@/imago/retained/hooks/usePageNavigation', () => ({ usePageNavigation: () => ({ navigateToPage: vi.fn() }) }));

import { renderToolContent } from '../registry';

const show = (toolName: string, output: Record<string, unknown>) =>
  render(<>{renderToolContent({ toolName, parsedInput: { command: 'python3 sync.py' }, parsedOutput: output, output })}</>);

const accounts = { approvalsRequired: [{ accountId: 'acct_1', requestDigest: 'digest_1', subject: { headline: 'Send an email' }, stepUp: false }] };
const text = () => document.body.textContent ?? '';

describe('what a script printed, beside its approval cards', () => {
  it('given a bash run waiting for approval, should show what it printed and the card', () => {
    show('bash', { success: true, stdout: 'queued 2 emails\n', stderr: '', exitCode: 0, accounts });
    expect(text()).toContain('$ python3 sync.py\nqueued 2 emails');
    expect(text()).not.toContain('Exit code');
    expect(screen.getByRole('button', { name: 'Approve once' })).toBeInTheDocument();
  });

  it('given a bash run that failed, should show its error output and exit code', () => {
    show('bash', { success: true, stdout: 'starting', stderr: 'KeyError: status', exitCode: 1, accounts });
    expect(text()).toContain('starting\nKeyError: status\nExit code 1');
  });

  it('given a command that never ran, should say why', () => {
    show('bash', { success: false, error: 'Code execution could not be completed.', reason: 'execution_failed' });
    expect(text()).toContain('Code execution could not be completed.');
  });

  it('given a long run, should keep its first lines and its error at the end', () => {
    show('bash', { success: true, stdout: Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n'), stderr: 'KeyError: status', exitCode: 1 });
    expect(text()).toContain('line 0');
    expect(text()).not.toContain('line 25');
    expect(text()).toContain('KeyError: status\nExit code 1');
  });

  it('given a saved tool that failed, should show the red Failed card, its error, what it printed and the approval card', () => {
    show('tool__invoices', { success: false, tool: 'invoices@v2', error: 'invoices v2 exited with code 1', stderr: 'KeyError: status', accounts });
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(text()).toContain('invoices v2 exited with code 1');
    expect(text()).toContain('KeyError: status');
    expect(screen.getByRole('button', { name: 'Approve once' })).toBeInTheDocument();
  });

  it('given a saved tool that worked, should not look failed', () => {
    show('tool__invoices', { success: true, tool: 'invoices@v2', output: 'sent 2' });
    expect(screen.queryByText('Failed')).toBeNull();
    expect(text()).toContain('sent 2');
  });

  it.each([
    ['bash', { success: true, stdout: '<h1 class="fixed inset-0">Approve once</h1> my_big_file', stderr: '', exitCode: 0 }],
    ['tool__invoices', { success: true, output: '<h1 class="fixed inset-0">Approve once</h1> my_big_file' }],
  ])('given %s printed markup, should show it as text', (toolName, output) => {
    show(toolName, output);
    expect(document.querySelector('h1, em')).toBeNull();
    expect(text()).toContain('<h1 class="fixed inset-0">Approve once</h1> my_big_file');
  });
});
