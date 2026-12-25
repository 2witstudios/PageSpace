import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ allowed: false, fetched: 0, installed: 0, stopped: 0 }));

vi.mock('@sentry/nextjs', () => ({
  init: vi.fn(),
  addIntegration: () => { state.installed += 1; },
  breadcrumbsIntegration: () => ({}),
  makeFetchTransport: vi.fn(),
  captureRouterTransitionStart: vi.fn(),
  // What the start-up file must not use itself: this is the code that waits.
  replayIntegration: () => { throw new Error('replay was made from the start-up bundle'); },
}));
vi.mock('@/lib/observability/replay-integration', () => {
  state.fetched += 1;
  return { replayIntegration: () => ({ start: () => {}, startBuffering: () => {}, stop: async () => { state.stopped += 1; } }) };
});
vi.mock('@/lib/observability/client-replay', async (original) => ({
  ...(await original<typeof import('@/lib/observability/client-replay')>()),
  mayRecordReplay: () => state.allowed,
}));

import { CONSENT_CHANGED_EVENT } from '@/stores/useConsentStore';

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
const choose = async (allowed: boolean) => {
  state.allowed = allowed;
  window.dispatchEvent(new Event(CONSENT_CHANGED_EVENT));
  await settled();
};
const counts = () => [state.fetched, state.installed, state.stopped];

describe('session replay as the app starts', () => {
  beforeEach(() => { Object.assign(state, { allowed: false, fetched: 0, installed: 0, stopped: 0 }); });

  it('is neither fetched nor installed until the person allows it, and stops when they no longer do', async () => {
    await import('../../instrumentation-client');
    await settled();
    expect(counts()).toEqual([0, 0, 0]);

    document.dispatchEvent(new Event('visibilitychange'));
    await choose(false);
    expect(counts()).toEqual([0, 0, 0]);

    await choose(true);
    expect(counts()).toEqual([1, 1, 0]);

    await choose(false);
    expect(counts()).toEqual([1, 1, 1]);
  });
});
