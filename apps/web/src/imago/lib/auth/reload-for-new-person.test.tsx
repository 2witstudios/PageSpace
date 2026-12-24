// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { useAuthStore } from '@/stores/useAuthStore';
import { ReloadForNewPerson } from './reload-for-new-person';

const signIn = (id: string) => act(async () => useAuthStore.getState().setUser({ id, name: id, email: null }));

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  await signIn('ada');
});

describe('ReloadForNewPerson', () => {
  it('should load the page anew when the session is someone else’s', async () => {
    const reload = vi.fn();
    render(<ReloadForNewPerson viewerId="ada" reload={reload} />);
    await signIn('ben');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('should leave a page alone that was rendered for the new person already', async () => {
    const reload = vi.fn();
    render(<ReloadForNewPerson viewerId="ben" reload={reload} />);
    await signIn('ben');
    expect(reload).not.toHaveBeenCalled();
  });

  it('should still load it anew when a refresh of the layout named the new person first', async () => {
    const reload = vi.fn();
    const { rerender } = render(<ReloadForNewPerson viewerId="ada" reload={reload} />);
    rerender(<ReloadForNewPerson viewerId="ben" reload={reload} />);
    await signIn('ben');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('should leave it alone when the same person comes back after an expired session', async () => {
    const reload = vi.fn();
    render(<ReloadForNewPerson viewerId="ada" reload={reload} />);
    await act(async () => useAuthStore.getState().endSession());
    await signIn('ada');
    expect(reload).not.toHaveBeenCalled();
  });
});
