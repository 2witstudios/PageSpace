// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDocumentManagerStore } from '@/stores/useDocumentManagerStore';

vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/imago/retained/hooks/useSocket', () => ({ useSocket: vi.fn(() => ({ id: 'socket-123' })) }));

import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { toast } from 'sonner';
import { useContentModeConversion } from '../useContentModeConversion';

const pageId = 'page-123';
const refresh = vi.fn(async () => undefined);
const answer = (body: object, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as Response;
const sent = (method: string) =>
  vi.mocked(fetchWithAuth).mock.calls.some(([, init]) => init?.method === method);

function openDocument(id: string, isDirty: boolean) {
  const { upsertDocument, updateDocument } = useDocumentManagerStore.getState();
  upsertDocument(id, 'original', 'html', 3);
  updateDocument(id, { isDirty, lastUpdateTime: Date.now() - 1000 });
  return renderHook(() => useContentModeConversion(id, refresh)).result;
}

beforeEach(() => {
  useDocumentManagerStore.setState({
    documents: new Map(),
    activeDocumentId: null,
    savingDocuments: new Set(),
    conflicts: new Map(),
    resolvingConflicts: new Set(),
  });
  vi.clearAllMocks();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});
afterEach(cleanup);

describe('useContentModeConversion', () => {
  it('given unsaved edits, should save them, then load the converted page', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) =>
      init?.method === 'PATCH'
        ? answer({ contentRevision: 4 })
        : answer({ content: 'converted', contentMode: 'markdown', contentRevision: 5 }));
    const hook = openDocument(pageId, true);

    await act(() => hook.current.convert('markdown', 'html'));

    expect(vi.mocked(fetchWithAuth).mock.calls.map(([, init]) => init?.method)).toEqual(['PATCH', 'POST']);
    expect(useDocumentManagerStore.getState().documents.get(pageId)).toMatchObject({
      content: 'converted', contentMode: 'markdown', contentRevision: 5, isDirty: false,
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith('Converted to Markdown');
  });

  it('given a parked conflict, should tell the user to resolve it rather than to save first', async () => {
    const hook = openDocument(pageId, true);
    useDocumentManagerStore.getState().setConflict(pageId, {
      remoteContent: 'their text',
      remoteContentRevision: 4,
      detectedAt: 1,
    });

    await act(() => hook.current.convert('markdown', 'html'));

    expect(toast.error).toHaveBeenCalledWith('Resolve the editing conflict on this page before converting');
    expect(sent('POST')).toBe(false);
  });

  it('given a save that fails without parking a conflict, should ask to save first', async () => {
    // A 409 whose follow-up read fails: the save returns false but parks no conflict.
    vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => {
      if (init?.method === 'PATCH') return answer({ error: 'Page was modified', currentContentRevision: 4 }, 409);
      throw new Error('network down');
    });
    const hook = openDocument(pageId, true);

    await act(() => hook.current.convert('markdown', 'html'));

    expect(toast.error).toHaveBeenCalledWith('Please save your changes before converting');
    expect(useDocumentManagerStore.getState().conflicts.has(pageId)).toBe(false);
    expect(sent('POST')).toBe(false);
  });

  it.each(['clean conversion', 'dirty save', 'dirty conversion'])('keeps edits typed during %s', async (stage) => {
    const id = `${pageId}-${stage}`;
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    vi.mocked(fetchWithAuth).mockImplementation((_url, init) =>
      init?.method === 'PATCH' && stage !== 'dirty save' ? Promise.resolve(answer({ contentRevision: 4 })) : pending);
    const hook = openDocument(id, stage !== 'clean conversion');

    let converting!: Promise<void>;
    act(() => { converting = hook.current.convert('markdown', 'html'); });
    await vi.waitFor(() => expect(sent(stage === 'dirty save' ? 'PATCH' : 'POST')).toBe(true));
    act(() => useDocumentManagerStore.getState().updateDocument(id, {
      content: 'new local typing', isDirty: true, lastUpdateTime: Date.now() + 1,
    }));
    await act(async () => {
      release(answer(stage === 'dirty save'
        ? { contentRevision: 4 }
        : { content: 'converted original', contentMode: 'markdown', contentRevision: stage === 'clean conversion' ? 4 : 5 }));
      await converting;
    });

    expect(hook.current.isConverting).toBe(false);
    expect(useDocumentManagerStore.getState().documents.get(id)).toMatchObject({
      content: 'new local typing', contentMode: 'html', isDirty: true,
      contentRevision: stage === 'clean conversion' ? 3 : 4,
    });
    if (stage === 'dirty save') expect(sent('POST')).toBe(false);
  });
});
