// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Workflow } from '@/imago/retained/components/workflows/types';

// The task list's own page counts toward the 10 context pages. The form has no control that adds one, so what the
// dialog sends never grows past what the workflow already had.
const api = vi.hoisted(() => ({ post: vi.fn(async () => ({})), patch: vi.fn(async () => ({})), fetchJSON: vi.fn(async () => []) }));
vi.mock('@/lib/auth/auth-fetch', () => api);
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/imago/retained/hooks/useAutomationSpendContext', () => ({ useAutomationSpendContext: () => undefined }));
const pageIds = (count: number) => Array.from({ length: count }, (_, i) => `page-${i}`);
const workflow = (id: string, contextPageIds: string[]) => ({
  id, name: id, prompt: 'Summarize', steps: null, agentPageId: 'agent', contextPageIds, cronExpression: '0 9 * * *', timezone: 'UTC', isEnabled: true,
});
const list = vi.hoisted(() => ({ workflows: [] as unknown[] }));
vi.mock('@/imago/retained/hooks/useWorkflows', () => ({
  useWorkflows: () => ({ workflows: list.workflows, isLoading: false, mutate: vi.fn(), runWorkflow: vi.fn(), toggleWorkflow: vi.fn(), deleteWorkflow: vi.fn() }),
}));
vi.mock('@/imago/retained/components/workflows/WorkflowList', () => ({
  WorkflowList: ({ workflows, onEdit }: { workflows: Workflow[]; onEdit: (workflow: Workflow) => void }) =>
    workflows.map((wf) => <button key={wf.id} onClick={() => onEdit(wf)}>{`Edit ${wf.id}`}</button>),
}));
import { TaskListWorkflowsDialog } from './TaskListWorkflowsDialog';

const open = () => render(<TaskListWorkflowsDialog open onOpenChange={vi.fn()} driveId="drive" pageId="tasks" taskListTitle="Tasks" />);
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('an edit sends back the 10 context pages the workflow has, the task list among them', async () => {
  const full = [...pageIds(9), 'tasks'];
  list.workflows = [workflow('full', full), workflow('elsewhere', pageIds(10))];
  open();
  // A workflow that doesn't have the task list as a context page is not offered here, so none has it added.
  expect(screen.queryByText('Edit elsewhere')).toBeNull();

  fireEvent.click(screen.getByText('Edit full'));
  fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
  await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/workflows/full', expect.objectContaining({ contextPageIds: full })));
});

it('a new workflow has the task list as its one context page', async () => {
  list.workflows = [];
  open();
  fireEvent.click(screen.getByRole('button', { name: 'New workflow' }));
  fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Daily' } });
  fireEvent.keyDown(screen.getByRole('button', { name: 'Add step' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'AI step' }));
  fireEvent.change(screen.getByPlaceholderText('Write a daily summary report...'), { target: { value: 'Summarize' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/workflows', expect.objectContaining({ contextPageIds: ['tasks'] })));
});
