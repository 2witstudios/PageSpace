/**
 * ADR 0012 T3 — a relayed `bash` run whose script hit requests that need a
 * person's approval shows the same approval card `http_request` shows, once
 * per distinct request; a run without pending approvals renders as before.
 */
import { describe, expect, it } from 'vitest';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToolContent, toolRenderers } from '../registry';
import { ActionResultRenderer } from '../ActionResultRenderer';
import { RichContentRenderer } from '../RichContentRenderer';
import { AccountApprovalCard } from '@/components/ai/shared/chat/tool-calls/HttpRequestRenderer';

const render = (parsedOutput: Record<string, unknown>) =>
  toolRenderers['bash']({ toolName: 'bash', parsedInput: { command: 'python3 sync.py' }, parsedOutput, output: parsedOutput } as Parameters<(typeof toolRenderers)['bash']>[0]);

function elementsOf(node: ReactNode, into: ReactElement<{ children?: ReactNode }>[] = []): ReactElement<{ children?: ReactNode }>[] {
  if (Array.isArray(node)) node.forEach((child) => elementsOf(child, into));
  else if (isValidElement<{ children?: ReactNode }>(node)) {
    into.push(node);
    elementsOf(node.props.children, into);
  }
  return into;
}
const collectTypes = (node: ReactNode): unknown[] => elementsOf(node).map((element) => element.type);

const approval = (digest: string) => ({ accountId: 'acct_1', requestDigest: digest, subject: { headline: 'Send email' }, stepUp: false });

describe('bash renderer with an account relay', () => {
  it('given pending approvals, should render the command and one approval card per request', () => {
    const result = render({ success: true, stdout: 'queued 2', exitCode: 0, accounts: { requests: 2, byAccount: [], approvalsRequired: [approval('d1'), approval('d2')] } });
    const types = collectTypes(result);
    expect({ content: types.filter((type) => type === RichContentRenderer).length, cards: types.filter((type) => type === AccountApprovalCard).length }).toEqual({ content: 1, cards: 2 });
  });

  it('given no pending approvals, should render only the command', () => {
    const result = render({ success: true, stdout: 'ok', exitCode: 0, accounts: { requests: 3, byAccount: [], approvalsRequired: [] } });
    expect(isValidElement(result) && result.type).toBe(RichContentRenderer);
  });
});

describe('a saved tool__ result with an account relay', () => {
  const renderSaved = (toolName: string, parsedOutput: Record<string, unknown>) =>
    renderToolContent({ toolName, parsedInput: { csvPath: 'a.csv' }, parsedOutput, output: parsedOutput });

  it('given pending approvals, should render the result and one approval card per request', () => {
    const output = { success: true, tool: 'billing_report@v2', output: { sent: 0 }, accounts: { requests: 1, byAccount: [], approvalsRequired: [approval('d1')] } };
    const types = collectTypes(renderSaved('tool__billing_report', output));
    expect({ result: types.filter((type) => type === RichContentRenderer).length, cards: types.filter((type) => type === AccountApprovalCard).length }).toEqual({ result: 1, cards: 1 });
  });

  it('given no pending approvals, should render only the result', () => {
    const result = renderSaved('tool__billing_report', { success: true, tool: 'billing_report@v2', accounts: { requests: 1, byAccount: [], approvalsRequired: [] } });
    expect(isValidElement(result) && result.type).toBe(RichContentRenderer);
  });

  it('given a run, should show its output, and on failure its stderr and how to fix it', () => {
    const contentOf = (node: unknown) => (isValidElement(node) ? (node.props as { title: string; content: string }) : null);
    const ok = contentOf(renderSaved('tool__overdue', { success: true, tool: 'overdue@v2', output: 2 }));
    expect(ok).toMatchObject({ title: 'tool__overdue' });
    expect(ok?.content).toContain('2');
    const parts = elementsOf(renderSaved('tool__overdue', {
      success: false, tool: 'overdue@v2', error: 'overdue v2 exited with code 1', stderr: 'KeyError: status', fix: 'Read the source page', sourcePageId: 'pg_a',
    }));
    expect(parts.find((part) => part.type === ActionResultRenderer)?.props).toMatchObject({ success: false, title: 'tool__overdue', errorMessage: 'overdue v2 exited with code 1' });
    const failed = contentOf(parts.find((part) => part.type === RichContentRenderer));
    expect(failed?.content).toContain('KeyError: status');
    expect(failed?.content).toContain('Read the source page');
  });
});

