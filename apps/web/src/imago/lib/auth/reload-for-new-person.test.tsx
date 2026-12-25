// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { useEffect, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

/** A freshly loaded document: nothing in memory. */
const loadDocument = async () => {
  vi.resetModules();
  const { useAuthStore } = await import('@/stores/useAuthStore');
  const { ReloadForNewPerson } = await import('./reload-for-new-person');
  const { useTypedTextWarning } = await import('@/imago/ui/frame/unsaved-warning/use-unsaved-warning');
  const reload = vi.fn();
  const page = (viewerId: string, children: ReactNode = <p>what is open</p>) => <ReloadForNewPerson viewerId={viewerId} reload={reload}>{children}</ReloadForNewPerson>;
  return {
    reload,
    page,
    useTypedTextWarning,
    useAuthStore,
    show: (viewerId: string) => act(async () => void render(page(viewerId))),
    signIn: (id: string) => act(async () => useAuthStore.getState().setUser({ id, name: id, email: null })),
    endSession: () => act(async () => useAuthStore.getState().endSession()),
  };
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe('ReloadForNewPerson', () => {
  it('should load the page anew when the session is someone else’s, and show nothing meanwhile', async () => {
    const { reload, show, signIn } = await loadDocument();
    await show('ada');
    await signIn('ada');
    expect(screen.getByText('what is open')).toBeInTheDocument();
    await signIn('ben');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('what is open')).toBeNull();
  });

  it('should have taken the page away by the time it loads anew, so unsaved text does not hold it up', async () => {
    const { reload, page, useTypedTextWarning, signIn } = await loadDocument();
    const asked: boolean[] = [];
    reload.mockImplementation(() => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      asked.push(event.defaultPrevented || screen.queryByText('typing') !== null);
    });
    const Typing = () => {
      useTypedTextWarning(true);
      return <p>typing</p>;
    };
    render(page('ada', <Typing />));
    await signIn('ben');
    expect(asked).toEqual([false]);
  });

  it('should leave a page alone that was rendered for the new person already', async () => {
    const { reload, show, signIn } = await loadDocument();
    await show('ben');
    await signIn('ben');
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByText('what is open')).toBeInTheDocument();
  });

  it('should still load it anew when a refresh of the layout named the new person first', async () => {
    const { reload, page, signIn } = await loadDocument();
    const { rerender } = render(page('ada'));
    rerender(page('ben'));
    await signIn('ben');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('should leave it alone when the same person comes back after an expired session', async () => {
    const { reload, show, signIn, endSession } = await loadDocument();
    await show('ada');
    await signIn('ada');
    await endSession();
    await signIn('ada');
    expect(reload).not.toHaveBeenCalled();
  });

  it.each(['before the session names them', 'after it'])('should load it anew when someone else signed in without a page load, %s', async (when) => {
    const { reload, show, signIn, endSession } = await loadDocument();
    await show('ada');
    await signIn('ada');
    await endSession();
    cleanup();
    if (when === 'after it') await signIn('ben');
    await show('ben');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('what is open')).toBeNull();
  });

  /** Stands for whatever reads what is in memory: notes each render and each effect, with who the auth store names. */
  const watcher = (useAuthStore: Awaited<ReturnType<typeof loadDocument>>['useAuthStore']) => {
    const seen: string[] = [];
    const Watcher = () => {
      const user = useAuthStore((state) => state.user?.id ?? 'nobody');
      seen.push(`render as ${user}`);
      useEffect(() => void seen.push(`effect as ${user}`), [user]);
      return null;
    };
    return { seen, Watcher };
  };

  it.each(['before the session names them', 'after it'])('should never mount the page for someone who signed in without a page load, %s', async (when) => {
    const { reload, page, useAuthStore, show, signIn, endSession } = await loadDocument();
    await show('ada');
    await signIn('ada');
    await endSession();
    cleanup();
    if (when === 'after it') await signIn('ben');
    const { seen, Watcher } = watcher(useAuthStore);
    await act(async () => void render(page('ben', <Watcher />)));
    expect(seen).toEqual([]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('should never render the open page again once the session names someone else', async () => {
    const { reload, page, useAuthStore, signIn } = await loadDocument();
    await signIn('ada');
    const { seen, Watcher } = watcher(useAuthStore);
    render(page('ada', <Watcher />));
    seen.length = 0;
    // Not in act(), which would put every update in one commit whatever its priority.
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    try {
      useAuthStore.getState().setUser({ id: 'ben', name: 'ben', email: null });
      await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    } finally {
      vi.unstubAllGlobals();
    }
    expect(seen).toEqual([]);
  });
});
