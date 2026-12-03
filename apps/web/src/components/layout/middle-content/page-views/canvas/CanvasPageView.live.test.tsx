// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useDocumentManagerStore } from '@/stores/useDocumentManagerStore';
import CanvasPageView from './CanvasPageView';

const pageId = 'live-canvas';
type PageSignal = { pageId: string; socketId?: string };
const listeners = new Map<string, Set<(event?: PageSignal) => void>>();
const socket = {
  id: 'local',
  connected: true,
  emit: vi.fn(),
  on: (name: string, listener: (event?: PageSignal) => void) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name)?.add(listener);
  },
  off: (name: string, listener: (event?: PageSignal) => void) => listeners.get(name)?.delete(listener),
};
const pageEvent = (name: string, event?: PageSignal) =>
  act(async () => { listeners.get(name)?.forEach((listener) => listener(event)); });
const fetchPage = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: fetchPage }));
vi.mock('@/hooks/useSocket', () => ({ useSocket: () => socket }));
vi.mock('@/components/ai/shared', () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/stores/usePublishStatusStore', () => {
  const fetchStatus = () => undefined;
  return { usePublishStatusStore: (select: (state: { fetchStatus: typeof fetchStatus; statuses: Map<string, never> }) => unknown) =>
    select({ fetchStatus, statuses: new Map<string, never>() }) };
});
vi.mock('./settings/CanvasSettingsPanel', () => ({ CanvasSettingsPanel: () => null }));
vi.mock('@/components/layout/middle-content/page-views/document/DocumentConflictGate', () => ({ default: () => null }));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => children,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));
let selectTab: (tab: 'view' | 'code') => void;
const useTestTab = () => {
  const [tab, setTab] = React.useState<'view' | 'code'>('view');
  selectTab = setTab;
  return tab;
};
vi.mock('next/dynamic', () => ({
  default: () => ({ value, onChange }: { value: string; onChange: (value: string) => void }) =>
    <textarea value={value} onChange={() => undefined} onInput={(event) => onChange(event.currentTarget.value)} />,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/canvas',
  useSearchParams: () => new URLSearchParams({ tab: useTestTab() }),
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let page: { content: string; contentRevision: number; contentMode: 'html' };
const frame = () => container.querySelector('iframe')!;
const revision = () => new URL(frame().src).searchParams.get('v');

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  page = { content: '<h1>Original</h1>', contentRevision: 7, contentMode: 'html' };
  fetchPage.mockImplementation(async (input, options) => {
    const url = new URL(String(input), 'https://example.test');
    if (url.pathname === '/api/canvas/live-canvas/content') {
      const after = Number(url.searchParams.get('after') ?? '-1');
      return Response.json(after >= page.contentRevision ? { contentRevision: page.contentRevision } : page);
    }
    if (url.pathname !== '/api/pages/live-canvas') return new Response(null, { status: 404 });
    if (options?.method === 'PATCH') {
      const { content, expectedContentRevision } = JSON.parse(String(options.body));
      if (content !== page.content && expectedContentRevision !== page.contentRevision) {
        return Response.json({ currentContentRevision: page.contentRevision }, { status: 409 });
      }
      if (content !== page.content) page = { ...page, content, contentRevision: page.contentRevision + 1 };
    }
    return Response.json(page);
  });
  useDocumentManagerStore.setState({ documents: new Map(), conflicts: new Map(), savingDocuments: new Set() });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  listeners.clear();
  socket.emit.mockClear();
  fetchPage.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('CanvasPageView live preview', () => {
  test('reloads inline and fullscreen for committed content but keeps the same URL for duplicate events', async () => {
    await act(async () => root.render(<CanvasPageView pageId={pageId} driveId="owning-drive" />));
    expect(revision()).toBe('7');
    expect(socket.emit).toHaveBeenCalledWith('join_drive', 'owning-drive');

    page = { ...page, content: '<h1>External edit</h1>', contentRevision: 8 };
    await pageEvent('page:content-updated', { pageId });
    expect(revision()).toBe('8');

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Fullscreen preview"]')!.click());
    expect(container.querySelector('[role="dialog"] iframe')).toBe(frame());
    const fullscreenSrc = frame().src;
    await pageEvent('page:content-updated', { pageId });
    expect(frame().src).toBe(fullscreenSrc);

    page = { ...page, content: '', contentRevision: 9 };
    await pageEvent('page:content-updated', { pageId });
    expect(revision()).toBe('9');
    expect(useDocumentManagerStore.getState().getDocument(pageId)?.content).toBe('');
  });

  test('recovers an undo with no event while visible, then reconciles on reconnect', async () => {
    await act(async () => root.render(<CanvasPageView pageId={pageId} driveId="owning-drive" />));
    const initialContent = page.content;
    page = { ...page, content: '<h1>External edit</h1>', contentRevision: 8 };
    await pageEvent('page:content-updated', { pageId });
    page = { ...page, content: initialContent, contentRevision: 9 };
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(revision()).toBe('9');

    page = { ...page, content: '<p>After reconnect</p>', contentRevision: 10 };
    socket.emit.mockClear();
    await pageEvent('connect');
    expect(socket.emit).toHaveBeenCalledWith('join_drive', 'owning-drive');
    expect(revision()).toBe('10');
  });

  test('pauses fallback reads in a hidden document and while Code has no open preview', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    await act(async () => root.render(<CanvasPageView pageId={pageId} driveId="owning-drive" />));
    fetchPage.mockClear();

    visibility.mockReturnValue('hidden');
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(fetchPage).not.toHaveBeenCalled();

    visibility.mockReturnValue('visible');
    page = { ...page, contentRevision: 8 };
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(revision()).toBe('8');

    act(() => selectTab('code'));
    fetchPage.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(fetchPage).not.toHaveBeenCalled();
  });

  test('does not count a draft as committed, then reloads when Code autosave succeeds', async () => {
    await act(async () => root.render(<CanvasPageView pageId={pageId} driveId="owning-drive" />));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Fullscreen preview"]')!.click());
    act(() => selectTab('code'));
    const edit = (content: string) => act(() => {
      const field = container.querySelector('textarea')!;
      field.value = content;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });

    edit('');
    expect(revision()).toBe('7');
    await act(async () => vi.advanceTimersByTimeAsync(1_001));
    expect(revision()).toBe('8');
    expect(page.content).toBe('');

    const savedSrc = frame().src;
    edit('');
    await act(async () => vi.advanceTimersByTimeAsync(1_001));
    expect(frame().src).toBe(savedSrc);
  });

  test('refreshes a fullscreen preview while preserving an editor draft and its conflict baseline', async () => {
    await act(async () => root.render(<CanvasPageView pageId={pageId} driveId="owning-drive" />));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Fullscreen preview"]')!.click());
    act(() => selectTab('code'));
    act(() => {
      const field = container.querySelector('textarea')!;
      field.value = 'My draft';
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });

    page = { ...page, content: '<h1>Their edit</h1>', contentRevision: 8 };
    await pageEvent('page:content-updated', { pageId });
    expect(revision()).toBe('8');
    expect(useDocumentManagerStore.getState().getDocument(pageId)).toMatchObject({
      content: 'My draft', contentRevision: 7, isDirty: true,
    });
    await act(async () => vi.advanceTimersByTimeAsync(1_001));
    expect(useDocumentManagerStore.getState().conflicts.has(pageId)).toBe(true);
    expect(revision()).toBe('8');
  });
});
