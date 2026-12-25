import { describe, expect, it, vi } from 'vitest';
import { createReplayGate } from '../client-replay';
import { lateReplay } from '../late-replay';

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

const setUp = () => {
  const real = { start: vi.fn(), startBuffering: vi.fn(), stop: vi.fn(async () => undefined) };
  const install = vi.fn(() => real);
  let arrive = (): void => {};
  let fail = (): void => {};
  const load = vi.fn(() => new Promise<typeof install>((resolve, reject) => {
    arrive = () => resolve(install);
    fail = () => reject(new Error('offline'));
  }));
  return { real, install, load, arrive: async () => { arrive(); await settled(); }, fail: async () => { fail(); await settled(); } };
};

describe('lateReplay', () => {
  it('given recording is not allowed, should fetch nothing', () => {
    const { load } = setUp();
    const gate = createReplayGate({ allowed: () => false, create: () => lateReplay(load) });
    gate.sync();
    expect(load).not.toHaveBeenCalled();
  });

  it('given recording is allowed, should fetch the code once and install it once', async () => {
    const { load, install, arrive } = setUp();
    const gate = createReplayGate({ allowed: () => true, create: () => lateReplay(load) });
    gate.sync();
    gate.sync();
    expect(install).not.toHaveBeenCalled();
    await arrive();
    expect([load.mock.calls.length, install.mock.calls.length]).toEqual([1, 1]);
  });

  it('given permission is withdrawn before the code arrives, should never install it', async () => {
    const { load, install, arrive } = setUp();
    const choice = { allowed: true };
    const gate = createReplayGate({ allowed: () => choice.allowed, create: () => lateReplay(load) });
    gate.sync();
    choice.allowed = false;
    gate.sync();
    await arrive();
    expect(install).not.toHaveBeenCalled();
  });

  it('given permission is withdrawn and given back after it is installed, should stop it and start that one again', async () => {
    const { real, load, install, arrive } = setUp();
    const replay = lateReplay(load);
    await arrive();
    await replay.stop();
    replay.start();
    replay.startBuffering();
    expect([real.stop, real.start, real.startBuffering, install, load].map((call) => call.mock.calls.length)).toEqual([1, 1, 1, 1, 1]);
  });

  it('given the fetch fails, should try again at the next start', async () => {
    const { load, install, arrive, fail } = setUp();
    const replay = lateReplay(load);
    await fail();
    replay.start();
    await arrive();
    expect([load.mock.calls.length, install.mock.calls.length]).toEqual([2, 1]);
  });
});
