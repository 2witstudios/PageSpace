// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useDocumentManagerStore } from '@/imago/retained/stores/useDocumentManagerStore';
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
vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth: fetchPage }));
vi.mock('@/imago/retained/hooks/useSocket', () => ({ useSocket: () => socket }));
vi.mock('@/imago/retained/components/ai/shared', () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/imago/retained/stores/usePublishStatusStore', () => {
  const fetchStatus = () => undefined;
  return { usePublishStatusStore: (select: (state: { fetchStatus: typeof fetchStatus; statuses: Map<string, never> }) => unknown) =>
    select({ fetchStatus, statuses: new Map<string, never>() }) };
});
vi.mock('./settings/CanvasSettingsPanel', () => ({ CanvasSettingsPanel: () => null }));
vi.mock('@/imago/retained/components/layout/middle-content/page-views/document/DocumentConflictGate', () => ({ default: () => null }));
vi.mock('@/imago/retained/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => children,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@/imago/retained-adapters/theme', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('./useCanvasTab', () => ({ useCanvasTab: () => ({ activeTab: 'view', isReadOnly: false }) }));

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
  fetchPage.mockImplementation(async (input) => {
    const url = new URL(String(input), 'https://example.test');
    if (url.pathname === '/api/canvas/live-canvas/content') {
      const after = Number(url.searchParams.get('after') ?? '-1');
      return Response.json(after >= page.contentRevision ? { contentRevision: page.contentRevision } : page);
    }
    return url.pathname === '/api/pages/live-canvas' ? Response.json(page) : new Response(null, { status: 404 });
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

});
