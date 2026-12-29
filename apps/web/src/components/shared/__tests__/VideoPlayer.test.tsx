// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@/lib/files/download-file', () => ({ downloadFile: vi.fn() }));

import { VideoPlayer } from '../VideoPlayer';

const play = vi.fn().mockResolvedValue(undefined);
const player = () => document.querySelector('video') as HTMLVideoElement;
const opens = (width = 640) => {
  Object.defineProperty(player(), 'videoWidth', { value: width, configurable: true });
  fireEvent.loadedMetadata(player());
};
const failsAt = (time: number) => {
  player().currentTime = time;
  Object.defineProperty(player(), 'paused', { value: false, configurable: true });
  fireEvent.error(player());
};

beforeEach(() => {
  vi.useFakeTimers();
  play.mockClear();
  HTMLMediaElement.prototype.play = play;
  render(<VideoPlayer fileId="f1" />);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('VideoPlayer', () => {
  it('goes on where it was, with a new URL, when the old one has expired', () => {
    const element = player();
    opens();
    failsAt(3700);
    expect(player()).toBe(element);
    expect(player().getAttribute('src')).toBe('/api/files/f1/view?again=1');

    player().currentTime = 0;
    opens();
    expect(player().currentTime).toBe(3700);
    expect(play).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60 * 60_000);
    failsAt(7300);
    expect(player().getAttribute('src')).toBe('/api/files/f1/view?again=2');
  });

  it('stops after a second failure, and keeps the place for "Try again"', () => {
    opens();
    failsAt(50);
    failsAt(0);
    expect(player()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    opens();
    expect(player().currentTime).toBe(50);
  });

  it('offers a download for a format the browser cannot open', () => {
    fireEvent.error(player());
    expect(screen.getByText(/can’t play this video/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('keeps the sound of a video without a picture, and offers a download', () => {
    opens(0);
    expect(player()).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
  });
});
