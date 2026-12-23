// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockWorkflowRows } = vi.hoisted(() => ({
  // Rows returned by the fan-out's batch workflow lookup. Empty = unknown
  // workflow → AI-plan fallback (the tightest budget), matching the legacy
  // expectations below. `error` set = the lookup rejects (DB failure mode).
  mockWorkflowRows: { rows: [] as unknown[], error: null as Error | null },
}));

vi.mock('@pagespace/db/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () =>
          mockWorkflowRows.error
            ? Promise.reject(mockWorkflowRows.error)
            : Promise.resolve(mockWorkflowRows.rows),
      }),
    }),
  },
}));

vi.mock('../page-webhook-trigger-queries', () => ({
  claimTriggerFired: vi.fn(),
  setTriggerError: vi.fn(),
}));

vi.mock('../page-webhook-trigger-executor', () => ({
  executePageWebhookTrigger: vi.fn(),
}));

vi.mock('@pagespace/lib/security/distributed-rate-limit', () => ({
  checkDistributedRateLimit: vi.fn(),
  DISTRIBUTED_RATE_LIMITS: {
    PAGE_WEBHOOK: { maxAttempts: 30 },
    PAGE_WEBHOOK_TRIGGER: { maxAttempts: 5 },
    PAGE_WEBHOOK_AI_BUDGET: { maxAttempts: 60 },
    PAGE_WEBHOOK_DETERMINISTIC_BUDGET: { maxAttempts: 300 },
  },
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { api: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })) } },
}));

import { claimTriggerFired, setTriggerError } from '../page-webhook-trigger-queries';
import { executePageWebhookTrigger } from '../page-webhook-trigger-executor';
import { checkDistributedRateLimit } from '@pagespace/lib/security/distributed-rate-limit';
import { firePageWebhookTriggers } from '../fire-page-webhook-triggers';
import { loggers } from '@pagespace/lib/logging/logger-config';

/** Everything these modules logged. Taken at import: beforeEach clears the calls, not the loggers. */
const childLoggers = vi.mocked(loggers.api.child).mock.results.map((made) => made.value as Record<'warn' | 'error', ReturnType<typeof vi.fn>>);
const logged = () => JSON.stringify(childLoggers.flatMap(({ warn, error }) => [...warn.mock.calls, ...error.mock.calls]));
/** As drizzle words a failed query: the values it bound follow the marker. */
const failedQuery = () => new Error('Failed query: update "t" set "x" = $1\nparams: bound-secret');

const mockClaim = claimTriggerFired as unknown as ReturnType<typeof vi.fn>;
const mockSetError = setTriggerError as unknown as ReturnType<typeof vi.fn>;
const mockExecute = executePageWebhookTrigger as unknown as ReturnType<typeof vi.fn>;
const mockRateLimit = checkDistributedRateLimit as unknown as ReturnType<typeof vi.fn>;

const envelope = { content: 'deploy finished', meta: { sha: 'abc' } };
const aTrigger = (id: string) => ({ id, workflowId: `wf_${id}`, pageWebhookId: 'wh_1' }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  mockWorkflowRows.rows = [];
  mockWorkflowRows.error = null;
  mockClaim.mockResolvedValue({ success: true, data: undefined });
  mockSetError.mockResolvedValue({ success: true, data: undefined });
  mockRateLimit.mockResolvedValue({ allowed: true });
});

describe('firePageWebhookTriggers', () => {
  it('does nothing when there are no triggers', async () => {
    await firePageWebhookTriggers([], envelope);
    expect(mockRateLimit).not.toHaveBeenCalled();
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('executes the workflow and claims the trigger on success', async () => {
    mockExecute.mockResolvedValue({ success: true, durationMs: 1 });

    await firePageWebhookTriggers([aTrigger('t1')], envelope);

    expect(mockExecute).toHaveBeenCalledTimes(1);
    expect(mockExecute).toHaveBeenCalledWith(expect.objectContaining({ id: 't1' }), envelope);
    expect(mockClaim).toHaveBeenCalledWith('t1');
    expect(mockSetError).not.toHaveBeenCalled();
  });

  it('records an error when the execution reports failure', async () => {
    mockExecute.mockResolvedValue({ success: false, durationMs: 1, error: 'boom' });

    await firePageWebhookTriggers([aTrigger('t1')], envelope);

    expect(mockSetError).toHaveBeenCalledWith('t1', 'boom');
    expect(mockClaim).not.toHaveBeenCalled();
  });

  it('records an error and continues when one execution throws', async () => {
    mockExecute
      .mockRejectedValueOnce(new Error('exploded'))
      .mockResolvedValueOnce({ success: true, durationMs: 1 });

    await firePageWebhookTriggers([aTrigger('t1'), aTrigger('t2')], envelope);

    expect(mockSetError).toHaveBeenCalledWith('t1', 'exploded');
    expect(mockClaim).toHaveBeenCalledWith('t2');
  });

  it('keeps the values of a failed query out of the logs and the stored error', async () => {
    mockWorkflowRows.error = failedQuery();
    mockExecute.mockRejectedValueOnce(failedQuery());

    await firePageWebhookTriggers([aTrigger('t1')], envelope);

    expect(mockSetError).toHaveBeenCalledWith('t1', expect.stringContaining('Failed query: update'));
    expect(logged()).toContain('batch workflow lookup failed');
    expect(logged() + JSON.stringify(mockSetError.mock.calls)).not.toContain('bound-secret');
  });

  it('skips a trigger that is rate limited and records rate_limited without executing', async () => {
    mockRateLimit.mockImplementation((key: string) =>
      Promise.resolve({ allowed: !key.startsWith('page-webhook-trigger:') }),
    );

    await firePageWebhookTriggers([aTrigger('t1')], envelope);

    expect(mockRateLimit).toHaveBeenCalledWith('page-webhook-trigger:t1', expect.anything());
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockSetError).toHaveBeenCalledWith('t1', 'rate_limited');
    expect(mockClaim).not.toHaveBeenCalled();
  });

  it('isolates a rate-limited trigger from a healthy one in the same delivery', async () => {
    mockRateLimit.mockImplementation((key: string) =>
      Promise.resolve({ allowed: key !== 'page-webhook-trigger:t1' }),
    );
    mockExecute.mockResolvedValue({ success: true, durationMs: 1 });

    await firePageWebhookTriggers([aTrigger('t1'), aTrigger('t2')], envelope);

    expect(mockSetError).toHaveBeenCalledWith('t1', 'rate_limited');
    expect(mockExecute).toHaveBeenCalledTimes(1);
    expect(mockClaim).toHaveBeenCalledWith('t2');
  });

  it('consumes the per-WEBHOOK AI budget (keyed by pageWebhookId) BEFORE the per-trigger bucket on every attempted run', async () => {
    mockExecute.mockResolvedValue({ success: true, durationMs: 1 });

    await firePageWebhookTriggers([aTrigger('t1')], envelope);

    expect(mockRateLimit).toHaveBeenCalledWith(
      'page-webhook-ai-budget:wh_1',
      expect.objectContaining({ maxAttempts: 60 }),
    );
    // Budget first: every attempted run draws the shared webhook budget, so
    // the aggregate bound holds even when per-trigger buckets are fresh.
    expect(mockRateLimit.mock.calls[0][0]).toBe('page-webhook-ai-budget:wh_1');
    expect(mockRateLimit.mock.calls[1][0]).toBe('page-webhook-trigger:t1');
    expect(mockClaim).toHaveBeenCalledWith('t1');
  });

  it('bounds AGGREGATE runs: an exhausted webhook AI budget rate-limits every trigger even when each per-trigger bucket is fresh', async () => {
    mockRateLimit.mockImplementation((key: string) =>
      Promise.resolve({ allowed: !key.startsWith('page-webhook-ai-budget:') }),
    );

    await firePageWebhookTriggers([aTrigger('t1'), aTrigger('t2')], envelope);

    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockSetError).toHaveBeenCalledWith('t1', 'rate_limited');
    expect(mockSetError).toHaveBeenCalledWith('t2', 'rate_limited');
    expect(mockClaim).not.toHaveBeenCalled();
  });

  it('still executes (and lets the executor reject) a trigger without a pageWebhookId instead of crashing the budget check', async () => {
    mockExecute.mockResolvedValue({ success: false, durationMs: 1, error: 'Trigger is not anchored to a page webhook' });
    const orphan = { id: 't9', workflowId: 'wf_t9', pageWebhookId: null } as never;

    await firePageWebhookTriggers([orphan], envelope);

    const budgetCalls = mockRateLimit.mock.calls.filter(([key]) =>
      String(key).startsWith('page-webhook-ai-budget:'),
    );
    expect(budgetCalls).toHaveLength(0);
    expect(mockSetError).toHaveBeenCalledWith('t9', 'Trigger is not anchored to a page webhook');
  });

  it('never throws even if the whole fan-out misbehaves', async () => {
    mockExecute.mockResolvedValue({ success: true, durationMs: 1 });
    await expect(
      firePageWebhookTriggers([aTrigger('t1')], envelope),
    ).resolves.toBeUndefined();
  });

  it('never throws when the batch workflow lookup itself fails, and falls back to the AI plan for every trigger', async () => {
    // The batch lookup runs BEFORE the per-trigger Promise.allSettled, so a
    // DB blip here isn't isolated by that machinery the way per-trigger
    // failures are — this is the function's own "never throws" contract
    // being tested at its actual weak point.
    mockWorkflowRows.error = new Error('connection terminated');
    mockExecute.mockResolvedValue({ success: true, durationMs: 1 });

    await expect(
      firePageWebhookTriggers([aTrigger('t1')], envelope),
    ).resolves.toBeUndefined();

    // Falls back to the AI plan (tightest budget) exactly like an unmatched
    // workflow row would — not the deterministic budget, and not a crash.
    const keys = mockRateLimit.mock.calls.map(([key]) => key);
    expect(keys).toContain('page-webhook-ai-budget:wh_1');
    expect(mockClaim).toHaveBeenCalledWith('t1');
  });
});

describe('firePageWebhookTriggers — deterministic budget branch', () => {
  const toolStep = { kind: 'tool', toolName: 'insert_content', args: {} };
  const channelStep = { kind: 'tool', toolName: 'send_channel_message', args: {} };

  it('all-deterministic workflows draw the deterministic budget, never the AI budget', async () => {
    mockWorkflowRows.rows = [
      { id: 'wf_t1', steps: [toolStep], prompt: '', agentPageId: null },
    ];
    mockExecute.mockResolvedValue({ success: true, durationMs: 1 });

    await firePageWebhookTriggers([aTrigger('t1')], envelope);

    const keys = mockRateLimit.mock.calls.map(([key]) => key);
    expect(keys).toContain('page-webhook-deterministic-budget:wh_1');
    expect(keys).not.toContain('page-webhook-ai-budget:wh_1');
    expect(mockClaim).toHaveBeenCalledWith('t1');
  });

  it('chains with a send_channel_message step also draw the shared 30/min channel bucket', async () => {
    mockWorkflowRows.rows = [
      { id: 'wf_t1', steps: [channelStep], prompt: '', agentPageId: null },
    ];
    mockExecute.mockResolvedValue({ success: true, durationMs: 1 });

    await firePageWebhookTriggers([aTrigger('t1')], envelope);

    expect(mockRateLimit).toHaveBeenCalledWith(
      'page-webhook:wh_1',
      expect.objectContaining({ maxAttempts: 30 }),
    );
  });

  it('an exhausted channel bucket blocks the channel-posting chain without executing', async () => {
    mockWorkflowRows.rows = [
      { id: 'wf_t1', steps: [channelStep], prompt: '', agentPageId: null },
    ];
    mockRateLimit.mockImplementation((key: string) =>
      Promise.resolve({ allowed: !key.startsWith('page-webhook:') }),
    );

    await firePageWebhookTriggers([aTrigger('t1')], envelope);

    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockSetError).toHaveBeenCalledWith('t1', 'rate_limited');
  });

  it('charges the channel bucket once per send_channel_message step, not once per run', async () => {
    // A chain with 3 posting steps must consume 3 tokens up front — charging
    // only 1 would let a single fire post 3x what the bucket actually admitted.
    mockWorkflowRows.rows = [
      { id: 'wf_t1', steps: [channelStep, channelStep, channelStep], prompt: '', agentPageId: null },
    ];
    mockExecute.mockResolvedValue({ success: true, durationMs: 1 });

    await firePageWebhookTriggers([aTrigger('t1')], envelope);

    const channelCalls = mockRateLimit.mock.calls.filter(([key]) => key === 'page-webhook:wh_1');
    expect(channelCalls).toHaveLength(3);
    expect(mockExecute).toHaveBeenCalledTimes(1);
  });

  it('blocks the run if the channel bucket runs out partway through the chain\'s tokens', async () => {
    mockWorkflowRows.rows = [
      { id: 'wf_t1', steps: [channelStep, channelStep, channelStep], prompt: '', agentPageId: null },
    ];
    let channelCalls = 0;
    mockRateLimit.mockImplementation((key: string) => {
      if (key !== 'page-webhook:wh_1') return Promise.resolve({ allowed: true });
      channelCalls++;
      return Promise.resolve({ allowed: channelCalls <= 2 });
    });

    await firePageWebhookTriggers([aTrigger('t1')], envelope);

    expect(channelCalls).toBe(3);
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockSetError).toHaveBeenCalledWith('t1', 'rate_limited');
  });

  it('mixed chains (ai + tool) stay on the AI budget', async () => {
    mockWorkflowRows.rows = [
      {
        id: 'wf_t1',
        steps: [toolStep, { kind: 'ai', prompt: 'p', agentPageId: 'agent_1' }],
        prompt: '',
        agentPageId: null,
      },
    ];
    mockExecute.mockResolvedValue({ success: true, durationMs: 1 });

    await firePageWebhookTriggers([aTrigger('t1')], envelope);

    const keys = mockRateLimit.mock.calls.map(([key]) => key);
    expect(keys).toContain('page-webhook-ai-budget:wh_1');
    expect(keys).not.toContain('page-webhook-deterministic-budget:wh_1');
  });

  it('legacy workflows (steps null) stay on the AI budget', async () => {
    mockWorkflowRows.rows = [
      { id: 'wf_t1', steps: null, prompt: 'legacy prompt', agentPageId: 'agent_1' },
    ];
    mockExecute.mockResolvedValue({ success: true, durationMs: 1 });

    await firePageWebhookTriggers([aTrigger('t1')], envelope);

    const keys = mockRateLimit.mock.calls.map(([key]) => key);
    expect(keys).toContain('page-webhook-ai-budget:wh_1');
  });
});
