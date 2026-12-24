// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/useAuthStore';
import { useOnboardingHandoffStore } from '@/stores/useOnboardingHandoffStore';
import { useOnboardingHandoff } from '../useOnboardingHandoff';

const ask = () => act(() => useOnboardingHandoffStore.getState().setPendingRequest('run my bakery'));
const open = (send: ReturnType<typeof vi.fn>, ready = true) => renderHook((props: { ready: boolean }) => useOnboardingHandoff({ ready: props.ready, send }), { initialProps: { ready } });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  useOnboardingHandoffStore.setState({ pendingRequest: null });
  useAuthStore.setState({ user: { id: 'ada', name: 'Ada', email: null } });
});

describe('the first request from onboarding', () => {
  it('should be sent once, with who asked, when the assistant is ready', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const { rerender } = open(send, false);
    ask();
    expect(send).not.toHaveBeenCalled();
    rerender({ ready: true });
    rerender({ ready: true });
    await waitFor(() => expect(send.mock.calls).toEqual([[{ text: 'run my bakery', userId: 'ada' }]]));
    expect(sessionStorage.length).toBe(0);
  });

  it('should be kept after a refusal, not sent again at once, and sent the next time the assistant opens', async () => {
    const refused = vi.fn().mockRejectedValue(new Error('refused'));
    const first = open(refused);
    ask();
    await waitFor(() => expect(useOnboardingHandoffStore.getState().pendingRequest).toEqual({ text: 'run my bakery', userId: 'ada' }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(refused).toHaveBeenCalledTimes(1);
    first.unmount();
    const send = vi.fn().mockResolvedValue(undefined);
    open(send);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  });

  it('should not go out for the next person after a refusal', async () => {
    const send = vi.fn().mockRejectedValue(new Error('refused'));
    const first = open(send);
    ask();
    await waitFor(() => expect(sessionStorage.length).toBe(1));
    first.unmount();
    act(() => useAuthStore.setState({ user: { id: 'ben', name: 'Ben', email: null } }));
    open(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sessionStorage.length).toBe(0);
  });

  it('should not be put back when the send fails after someone else signed in here', async () => {
    let fail: (reason: Error) => void = () => {};
    open(vi.fn(() => new Promise((_resolve, reject) => { fail = reject; })));
    ask();
    act(() => useAuthStore.setState({ user: { id: 'ben', name: 'Ben', email: null } }));
    await act(async () => { fail(new Error('refused')); });
    expect(useOnboardingHandoffStore.getState().pendingRequest).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it('should wait while another browser tab has someone else signed in, and go when the same person is back', async () => {
    const otherTabStored = (id: string) => act(() => {
      localStorage.setItem('ps-last-user-id', id);
      window.dispatchEvent(new StorageEvent('storage', { key: 'ps-last-user-id', newValue: id }));
    });
    const send = vi.fn().mockResolvedValue(undefined);
    const { rerender } = open(send, false);
    ask();
    otherTabStored('ben');
    rerender({ ready: true });
    expect(send).not.toHaveBeenCalled();
    otherTabStored('ada');
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  });
});
