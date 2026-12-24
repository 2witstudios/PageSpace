// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { beforeEach, expect, it, vi } from 'vitest';
import { PagePreviewCard } from '@/imago/retained/components/ai/shared/chat/tool-calls/PagePreviewCard';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth }));

const output = { presentation: 'preview', pageId: 'page' };
const mount = () => render(
  <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>
    <PagePreviewCard output={output} />
  </SWRConfig>,
);

beforeEach(() => fetchWithAuth.mockReset());

it('does not reveal the page title or link to a viewer denied current access', async () => {
  fetchWithAuth.mockResolvedValue(Response.json({ title: 'Private title' }, { status: 404 }));
  mount();
  expect(await screen.findByText('Page preview unavailable.')).toBeVisible();
  expect(screen.queryByText('Private title')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
});

it('renders authorized task details and excerpt with a link to the page’s own drive', async () => {
  fetchWithAuth.mockResolvedValue(Response.json({
    id: 'page', driveId: 'other-drive', title: 'Release notes', type: 'TASK_LIST',
    excerpt: 'What is shipping', hasMore: false,
    task: { status: 'in_progress', priority: 'high', dueDate: null },
    children: [{ id: 'task', title: 'Write the release notes', status: 'pending', priority: 'medium', dueDate: null }],
  }));
  mount();
  expect(await screen.findByRole('link', { name: 'Release notes' })).toHaveAttribute('href', '/other-drive/files/page');
  expect(screen.getByText('What is shipping')).toBeVisible();
  expect(screen.getByText('Write the release notes')).toBeVisible();
});