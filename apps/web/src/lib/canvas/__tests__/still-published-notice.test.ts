import { beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ warning: vi.fn(), info: vi.fn(), loading: vi.fn(() => 'toast-1'), success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth }));

import { EMPTY_PUBLISH_STATUS, usePublishStatusStore } from '@/stores/usePublishStatusStore';
import { noticeAfterUndo, noticeStillPublished } from '../still-published-notice';

const pricing = { pageId: 'p1', title: 'Pricing', canUnpublish: true };
const about = { pageId: 'p2', title: 'About', canUnpublish: true };
const answer = (...stillPublished: unknown[]) => ({ message: 'ok', stillPublished });
type Options = { description: string; duration: number; action?: { label: string; onClick: () => void } };
const shown = () => toast.warning.mock.calls[0] as unknown as [string, Options];

beforeEach(() => {
  vi.clearAllMocks();
  fetchWithAuth.mockResolvedValue({ ok: true, status: 200 });
  usePublishStatusStore.setState({ statuses: new Map() });
});

describe('noticeStillPublished', () => {
  it('given an answer with no published page, says nothing', () => {
    for (const body of [null, undefined, 'x', {}, { stillPublished: [] }, { stillPublished: 'x' }, { stillPublished: [null, {}] }]) {
      noticeStillPublished(body, 'trash');
    }
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('given pages the trash took off the public site, says so', () => {
    noticeStillPublished({ unpublished: true }, 'trash');
    expect(toast.info).toHaveBeenCalledWith('Taken off the public site.', { description: 'Restoring from the trash does not publish it again.' });
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('given a site that could not be checked, says so until it is closed', () => {
    noticeStillPublished({ siteUnchecked: true }, 'trash');
    expect(shown()[0]).toBe('Could not check the public site.');
    expect(shown()[1]).toMatchObject({ duration: Infinity });
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('given a page made private, says it is still published until it is closed, and unpublishes nothing by itself', () => {
    noticeStillPublished(answer(pricing), 'private');
    const [title, options] = shown();
    expect(title).toBe('“Pricing” is private, but still published.');
    expect(options).toMatchObject({ duration: Infinity, closeButton: true, action: { label: 'Unpublish' } });
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('given Unpublish, unpublishes the page and updates its shown status', async () => {
    usePublishStatusStore.getState().setStatus('p1', { ...EMPTY_PUBLISH_STATUS, published: true, url: 'https://x.test' });
    noticeStillPublished(answer(pricing), 'trash');
    expect(shown()[0]).toBe('“Pricing” could not be taken off the public site.');
    shown()[1].action?.onClick();
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith('Page unpublished', { id: 'toast-1' }));
    expect(fetchWithAuth.mock.calls).toEqual([['/api/pages/p1/publish', { method: 'DELETE' }]]);
    expect(usePublishStatusStore.getState().statuses.get('p1')).toMatchObject({ published: false, url: null });
  });

  it('given a page the person cannot unpublish, says who can and offers no button', () => {
    noticeStillPublished(answer({ ...pricing, canUnpublish: false }), 'trash');
    expect(shown()[1].action).toBeUndefined();
    expect(shown()[1].description).toContain('Someone who can edit it can unpublish it');
  });

  it('given several pages, names them and unpublishes only the ones the person can', async () => {
    noticeStillPublished(answer(pricing, about, { pageId: 'p3', title: 'Team', canUnpublish: false }), 'trash');
    const [title, options] = shown();
    expect(title).toBe('3 pages could not be taken off the public site.');
    expect(options.description).toContain('“Pricing”, “About”, “Team”. You can unpublish 2 of them.');
    options.action?.onClick();
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(fetchWithAuth.mock.calls.map(([url]) => url)).toEqual(['/api/pages/p1/publish', '/api/pages/p2/publish']);
  });

  it('given a page that could not be unpublished, says so by name and tries that one again', async () => {
    fetchWithAuth.mockResolvedValueOnce({ ok: true, status: 200 }).mockResolvedValueOnce({ ok: false, status: 500 });
    noticeStillPublished(answer(pricing, about), 'trash');
    shown()[1].action?.onClick();
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalled());
    const [title, options] = toast.error.mock.calls[0] as unknown as [string, Options];
    expect(title).toBe('Could not unpublish “About”.');
    expect(options.description).toBe('It is still published.');
    expect(toast.success).not.toHaveBeenCalled();
    options.action?.onClick();
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(fetchWithAuth).toHaveBeenLastCalledWith('/api/pages/p2/publish', { method: 'DELETE' });
  });

  it('given a page someone else has unpublished meanwhile, counts it as done', async () => {
    fetchWithAuth.mockResolvedValue({ ok: false, status: 404 });
    noticeStillPublished(answer(pricing), 'trash');
    shown()[1].action?.onClick();
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
  });
});

describe('noticeAfterUndo', () => {
  it('given an undo that left the public site alone, says nothing', () => {
    for (const body of [undefined, null, 'x', {}, { publicSite: null }, { publicSite: { trashed: {}, madePrivate: {} } }]) noticeAfterUndo(body);
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('given pages it took off and pages it made private, says both', () => {
    noticeAfterUndo({ publicSite: { trashed: { unpublished: true }, madePrivate: { stillPublished: [pricing] } } });
    expect(toast.info).toHaveBeenCalledWith('Taken off the public site.', expect.anything());
    expect(shown()[0]).toBe('“Pricing” is private, but still published.');
  });
});
