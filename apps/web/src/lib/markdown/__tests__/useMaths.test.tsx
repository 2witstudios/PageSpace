// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const maths = vi.hoisted(() => ({ loaded: false, load: vi.fn<() => Promise<void>>() }));
vi.mock('../maths-on-demand', async (original) => ({
  ...(await original<typeof import('../maths-on-demand')>()),
  isMathsLoaded: () => maths.loaded,
  loadMaths: maths.load,
}));

import { useMaths } from '../useMaths';

describe('useMaths', () => {
  beforeEach(() => {
    maths.loaded = false;
    maths.load.mockReset().mockResolvedValue(undefined);
  });

  it('downloads nothing for a message without maths', () => {
    const { result } = renderHook(() => useMaths('it costs $5'));
    expect(result.current).toBe(false);
    expect(maths.load).not.toHaveBeenCalled();
  });

  it('draws a message again once the renderer has arrived', async () => {
    const { result } = renderHook(() => useMaths('$$x$$'));
    expect(result.current).toBe(false);
    await waitFor(() => expect(result.current).toBe(true));
    expect(maths.load).toHaveBeenCalledTimes(1);
  });

  it('loads when maths appears while a message is streaming', async () => {
    const { result, rerender } = renderHook(({ text }) => useMaths(text), { initialProps: { text: 'so' } });
    expect(maths.load).not.toHaveBeenCalled();
    rerender({ text: 'so $$x$$' });
    await waitFor(() => expect(result.current).toBe(true));
  });

  it('draws at once when the renderer is already here', () => {
    maths.loaded = true;
    expect(renderHook(() => useMaths('$$x$$')).result.current).toBe(true);
  });

  it('keeps the source when the download fails', async () => {
    maths.load.mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useMaths('$$x$$'));
    await waitFor(() => expect(maths.load).toHaveBeenCalled());
    expect(result.current).toBe(false);
  });
});
