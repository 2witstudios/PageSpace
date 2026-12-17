import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  findCommand: vi.fn(),
  findPage: vi.fn(),
  update: vi.fn(),
  createAIProvider: vi.fn(),
  generateText: vi.fn(),
  gateUserCall: vi.fn(),
  releaseHold: vi.fn(),
  trackUsage: vi.fn(),
}));

vi.mock('@pagespace/db/db', () => ({
  db: {
    query: { commands: { findFirst: h.findCommand }, pages: { findFirst: h.findPage } },
    update: () => ({ set: (values: unknown) => ({ where: () => h.update(values) }) }),
  },
}));
vi.mock('@pagespace/db/operators', () => ({ eq: vi.fn() }));
vi.mock('@pagespace/db/schema/commands', () => ({ commands: { id: 'id' } }));
vi.mock('@pagespace/db/schema/core', () => ({ pages: { id: 'id' } }));
vi.mock('ai', () => ({ generateText: h.generateText }));
vi.mock('@/lib/ai/core/provider-factory', () => ({
  createAIProvider: h.createAIProvider,
  isProviderError: (p: { error?: string }) => Boolean(p.error),
}));
vi.mock('@/lib/ai/core/user-credit-hold', () => ({ gateUserCall: h.gateUserCall }));
vi.mock('@pagespace/lib/billing/credit-consume', () => ({ releaseHold: h.releaseHold }));
vi.mock('@pagespace/lib/monitoring/ai-monitoring', () => ({
  AIMonitoring: { trackUsage: h.trackUsage },
  discardUsageOutcome: vi.fn(),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { ai: { warn: vi.fn() } } }));

import { refreshCommandExamples } from '../skill-examples';

const GENERATED = 'make me a landing page\nbuild a site for my shop\nput up a page for the launch';

beforeEach(() => {
  vi.clearAllMocks();
  h.findCommand.mockResolvedValue({ id: 'cmd', trigger: 'site', description: 'Builds sites.', entryPageId: 'p', driveId: 'd' });
  h.findPage.mockResolvedValue({ content: 'body', driveId: 'd' });
  h.createAIProvider.mockResolvedValue({ model: {}, provider: 'openrouter', modelName: 'm', keySource: 'managed' });
  h.releaseHold.mockResolvedValue(undefined);
});

describe('refreshCommandExamples credit gate', () => {
  it('runs no model and writes nothing when the gate refuses', async () => {
    h.gateUserCall.mockResolvedValue({ allowed: false, reason: 'insufficient_credits' });

    await refreshCommandExamples('cmd', 'user');

    expect(h.generateText).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it("reserves the saver's own credits, then settles the real usage on that hold", async () => {
    h.gateUserCall.mockResolvedValue({ allowed: true, holdId: 'hold', walletId: 'wallet' });
    h.generateText.mockResolvedValue({ text: GENERATED, usage: { inputTokens: 10, outputTokens: 20 } });

    await refreshCommandExamples('cmd', 'user');

    expect(h.gateUserCall).toHaveBeenCalledWith('user', expect.objectContaining({ spend: { kind: 'personal' } }));
    expect(h.trackUsage).toHaveBeenCalledWith(expect.objectContaining({ holdId: 'hold', walletId: 'wallet' }));
    expect(h.update).toHaveBeenCalledWith({ examples: GENERATED.split('\n') });
    expect(h.releaseHold).not.toHaveBeenCalled();
  });

  it('releases the hold when the model call fails', async () => {
    h.gateUserCall.mockResolvedValue({ allowed: true, holdId: 'hold', walletId: 'wallet' });
    h.generateText.mockRejectedValue(new Error('provider down'));

    await refreshCommandExamples('cmd', 'user');

    expect(h.releaseHold).toHaveBeenCalledWith('hold');
    expect(h.update).not.toHaveBeenCalled();
  });
});
