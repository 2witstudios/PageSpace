/** GET/POST /api/onboarding: whether to onboard, starting (ONB-1.1, ONB-1.7) and finishing. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const state = vi.hoisted(() => ({ getOnboardingState: vi.fn(), startOnboarding: vi.fn(), markOnboardingComplete: vi.fn() }));
const remember = vi.hoisted(() => vi.fn());

const flag = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/lib/feature-flags/feature-flag-repository', () => ({ isFeatureEnabled: flag }));
vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((result: unknown) => result !== null && typeof result === 'object' && 'error' in result),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { api: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ audit: vi.fn() }));
vi.mock('@pagespace/lib/onboarding/onboarding-state', () => state);
vi.mock('@pagespace/lib/onboarding/onboarding-memory', () => ({ recordOnboardingContext: remember }));

import { GET, POST } from '../route';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';

type Auth = Awaited<ReturnType<typeof authenticateRequestWithOptions>>;
const post = (body: unknown) =>
  POST(new Request('http://localhost/api/onboarding', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(isAuthError).mockImplementation((result): result is never => typeof result === 'object' && result !== null && 'error' in result);
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({
    userId: 'u1', tokenVersion: 0, tokenType: 'session', sessionId: 's1', role: 'user', adminRoleVersion: 0,
  } as Auth);
  remember.mockResolvedValue({ written: true });
  flag.mockResolvedValue(true);
});

describe('GET /api/onboarding', () => {
  const get = async () => (await GET(new Request('http://localhost/api/onboarding'))).json();

  it('given a person who started but did not finish, should return their first conversation and never ask for the modal', async () => {
    state.getOnboardingState.mockResolvedValue({ completed: false, conversationId: 'c1' });
    expect(await get()).toEqual({ needsOnboarding: false, firstConversation: { completed: false, conversationId: 'c1' } });
    expect(flag).toHaveBeenCalledWith('first_conversation', 'u1');
  });

  it.each([['off', () => Promise.resolve(false)], ['unreadable', () => Promise.reject(new Error('db down'))]])(
    'given the first conversation is %s, should ask for the modal as before',
    async (_why, answer) => {
      flag.mockImplementation(answer);
      state.getOnboardingState.mockResolvedValue({ completed: false, conversationId: null });
      expect(await get()).toEqual({ needsOnboarding: true, firstConversation: null });
      state.getOnboardingState.mockResolvedValue({ completed: true, conversationId: null });
      expect(await get()).toEqual({ needsOnboarding: false, firstConversation: null });
    },
  );
});

describe('POST /api/onboarding, start', () => {
  const start = { action: 'start', conversationId: 'c1', firstRequest: 'Help with quotes' };

  it('should record the conversation, save the first request without a scale, and not finish onboarding', async () => {
    state.startOnboarding.mockResolvedValue({ status: 'started', conversationId: 'c1' });
    const response = await post(start);
    expect(await response.json()).toEqual({ ok: true, conversationId: 'c1', remembered: true });
    expect(state.startOnboarding).toHaveBeenCalledWith('u1', 'c1');
    expect(remember).toHaveBeenCalledWith('u1', { firstRequest: 'Help with quotes' });
    expect(state.markOnboardingComplete).not.toHaveBeenCalled();
  });

  it('given another tab started first, should return its conversation and leave its first request alone', async () => {
    state.startOnboarding.mockResolvedValue({ status: 'started', conversationId: 'earlier' });
    expect(await (await post(start)).json()).toEqual({ ok: true, conversationId: 'earlier', remembered: false });
    expect(remember).not.toHaveBeenCalled();
  });

  it('given the memory write fails, should still start', async () => {
    state.startOnboarding.mockResolvedValue({ status: 'started', conversationId: 'c1' });
    remember.mockRejectedValue(new Error('db down'));
    const response = await post(start);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ conversationId: 'c1', remembered: false });
  });

  it.each([['already_completed', 409], ['not_eligible', 404]])('given %s, should answer %i and save nothing', async (status, code) => {
    state.startOnboarding.mockResolvedValue({ status });
    expect((await post(start)).status).toBe(code);
    expect(remember).not.toHaveBeenCalled();
  });

  it('given the first conversation is off, should answer 409 and record nothing', async () => {
    flag.mockResolvedValue(false);
    expect((await post(start)).status).toBe(409);
    expect(state.startOnboarding).not.toHaveBeenCalled();
  });

  it('given no conversationId, should answer 400 without starting', async () => {
    expect((await post({ action: 'start' })).status).toBe(400);
    expect(state.startOnboarding).not.toHaveBeenCalled();
  });
});

describe('POST /api/onboarding, finish', () => {
  it("given today's modal body (no action), should save the answers and then finish", async () => {
    const response = await post({ scaleLabel: 'just me', firstRequest: 'Help with quotes' });
    expect(await response.json()).toEqual({ ok: true, remembered: true });
    expect(remember).toHaveBeenCalledWith('u1', { scaleLabel: 'just me', firstRequest: 'Help with quotes' });
    expect(remember.mock.invocationCallOrder[0]).toBeLessThan(state.markOnboardingComplete.mock.invocationCallOrder[0]);
  });

  it('given the memory write fails, should not finish, so the answers can be sent again', async () => {
    remember.mockRejectedValue(new Error('db down'));
    expect((await post({ scaleLabel: 'just me', firstRequest: 'x' })).status).toBe(500);
    expect(state.markOnboardingComplete).not.toHaveBeenCalled();
  });

  it('given a skip, should finish and write no memory', async () => {
    expect((await post({ action: 'finish' })).status).toBe(200);
    expect(remember).not.toHaveBeenCalled();
    expect(state.markOnboardingComplete).toHaveBeenCalledWith('u1');
  });

  it('given an unknown action or malformed JSON, should answer 400 and never finish', async () => {
    expect((await post({ action: 'restart' })).status).toBe(400);
    expect((await post('{')).status).toBe(400);
    expect(state.markOnboardingComplete).not.toHaveBeenCalled();
  });

  it('given no session, should refuse', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ error: NextResponse.json({}, { status: 401 }) } as Auth);
    expect((await post({ action: 'finish' })).status).toBe(401);
    expect(state.markOnboardingComplete).not.toHaveBeenCalled();
  });
});
