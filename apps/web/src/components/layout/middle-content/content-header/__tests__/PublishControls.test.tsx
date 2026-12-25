// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { usePublishStatusStore } from '@/stores/usePublishStatusStore';

const state = vi.hoisted(() => ({
  status: { published: true, url: 'https://pub.example/plan', available: true, canEdit: true, isStale: true } as Record<string, unknown>,
  calls: [] as { url: string; method: string }[],
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock('sonner', () => ({ toast: state.toast }));
vi.mock('@/imago/retained-adapters/navigation', () => ({ useParams: () => ({ driveId: 'd1' }) }));
vi.mock('../PublishSettingsFields', () => ({ PublishSettingsFields: () => <p>Fields</p> }));
vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    state.calls.push({ url, method });
    if (method === 'GET') return Response.json(state.status);
    if (method === 'POST') return Response.json({ published: true, url: 'https://pub.example/plan', available: true });
    return Response.json({});
  }),
}));

import PublishControls from '../PublishControls';

beforeEach(() => {
  usePublishStatusStore.setState({ statuses: new Map(), inFlight: new Map(), generations: new Map() });
});

afterEach(() => {
  cleanup();
  state.status = { published: true, url: 'https://pub.example/plan', available: true, canEdit: true, isStale: true };
  state.calls = [];
  vi.clearAllMocks();
});

describe('PublishControls on the shared publish actions', () => {
  it('the strip shows the stale chip and republishes', async () => {
    render(<PublishControls pageId="plan" variant="strip" />);
    expect(await screen.findByText('Published · changes not live')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Republish' }));
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Page updated'));
    expect(state.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(await screen.findByText('Published')).toBeTruthy();
  });

  it('the strip unpublishes', async () => {
    render(<PublishControls pageId="plan" variant="strip" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Unpublish' }));
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Page unpublished'));
    expect(await screen.findByRole('button', { name: 'Publish' })).toBeTruthy();
  });

  it.each([[true, 1], [false, 0]])('says beside Publish that a private page becomes public (private: %s)', async (isPrivate, lines) => {
    state.status = { published: false, available: true, canEdit: true };
    render(<PublishControls pageId="plan" variant="strip" isPrivate={isPrivate} />);
    await screen.findByRole('button', { name: 'Publish' });
    expect(screen.queryAllByText('Private in this drive. Publishing makes it public on the web.')).toHaveLength(lines);
  });

  it('the panel explains when publishing is unavailable', async () => {
    state.status = { published: false, available: false, canEdit: true };
    render(<PublishControls pageId="plan" variant="panel" />);
    expect(await screen.findByText("Publishing isn't available for this page.")).toBeTruthy();
  });

  it('the panel opens Publish settings and saves by republishing', async () => {
    state.status = { ...state.status, isStale: false };
    render(<PublishControls pageId="plan" variant="panel" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Publish settings' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save & republish' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Publish settings' })).toBeNull());
    expect(state.toast.success).toHaveBeenCalledWith('Page updated');
  });
});
