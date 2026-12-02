import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { UIMessage } from 'ai';

// --- DB mock -----------------------------------------------------------
// A minimal chainable select() that supports both .where().limit() (targeted
// lookup by messageId) and .where().orderBy().limit() (dismissal's "last
// assistant message" scan). Each test seeds the row(s) it wants returned.
let selectRows: unknown[] = [];
function makeSelectChain() {
  const chain = {
    from: vi.fn(() => chain),
    // The page adapter joins `conversations` since the reader cutover (epic
    // "Agent-Session Single Source of Truth", Phase 4 / D6, PR 12) — page
    // scope moved from `chat_messages.pageId` to `unifiedPageScope`.
    innerJoin: vi.fn(() => chain),
    where: vi.fn(() => chain),
    orderBy: vi.fn(() => chain),
    limit: vi.fn(() => Promise.resolve(selectRows)),
  };
  return chain;
}

vi.mock('@pagespace/db/db', () => ({
  db: {
    select: vi.fn(() => makeSelectChain()),
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
  ne: vi.fn(),
  and: vi.fn(),
  or: vi.fn(),
  desc: vi.fn(),
  sql: vi.fn(),
  exists: vi.fn(),
  lt: vi.fn(),
  gt: vi.fn(),
  isNull: vi.fn(),
  isNotNull: vi.fn(),
  inArray: vi.fn(),
}));
vi.mock('@pagespace/db/schema/conversations', () => ({
  messages: { pageId: 'messages.pageId' },
  conversations: { type: 'conversations.type', contextId: 'conversations.contextId', id: 'conversations.id' },
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { ai: { warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), info: vi.fn() } },
}));

// --- message-utils mock -------------------------------------------------
// convertDbMessageToUIMessage / convertGlobalAssistantMessageToUIMessage are
// stubbed to hand back the exact UIMessage the test seeded on the row (via
// `__uiMessage`), so these tests exercise the MERGE logic in ask-user-resume.ts
// against a known-shape message rather than the unrelated structured-content
// reconstruction pipeline (covered separately by message-utils' own tests).
// extractMessageContent/extractToolCalls/extractToolResults run for REAL so the
// persistence payload built from the merged message is genuinely exercised.
// vi.hoisted: vi.mock factories are hoisted above all other top-level code, so
// these mocks must be created through vi.hoisted to be visible inside them.
const { saveMessageToDatabase, saveGlobalAssistantMessageToDatabase } = vi.hoisted(() => ({
  saveMessageToDatabase: vi.fn().mockResolvedValue(undefined),
  saveGlobalAssistantMessageToDatabase: vi.fn().mockResolvedValue(undefined),
}));

// Keyed by row.id — set per-test via `uiMessagesById` below — rather than
// piggy-backing extra fields onto the DatabaseMessage-shaped object the real
// code constructs (which only carries fields convertDbMessageToUIMessage's
// real signature declares). vi.hoisted: must exist before the vi.mock
// factory below runs (imports, and therefore mock factories, execute before
// ordinary top-level `const`s in this file).
const uiMessagesById = vi.hoisted(() => new Map<string, UIMessage>());

vi.mock('@/lib/ai/core/message-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../message-utils')>();
  return {
    ...actual,
    convertDbMessageToUIMessage: vi.fn(async (row: { id: string }) => uiMessagesById.get(row.id)),
    convertGlobalAssistantMessageToUIMessage: vi.fn(async (row: { id: string }) => uiMessagesById.get(row.id)),
  };
});

// The repository choke point (SSoT Phase 2): the persist closures now call
// messageRepository.savePageMessage / saveGlobalMessage — forwarded to the
// same spies these tests always asserted on.
vi.mock('@/lib/repositories/message-repository', () => ({
  messageRepository: {
    savePageMessage: (args: Record<string, unknown>) =>
      saveMessageToDatabase(args).then(() => ({ saved: true, rev: 1 })),
    saveGlobalMessage: (args: Record<string, unknown>) =>
      saveGlobalAssistantMessageToDatabase(args).then(() => ({ saved: true, rev: 1 })),
  },
}));

import {
  extractClientAskUserResults,
  applyAskUserResultsToPageMessage,
  dismissPendingAskUserForPageConversation,
} from '../ask-user-resume';

const pendingPart = (toolCallId: string): UIMessage['parts'][number] => ({
  type: 'tool-ask_user',
  toolCallId,
  state: 'input-available',
  input: { questions: [{ header: 'Auth', question: 'Which?', options: [{ label: 'OAuth' }, { label: 'API key' }] }] },
} as UIMessage['parts'][number]);

const answeredPart = (toolCallId: string): UIMessage['parts'][number] => ({
  type: 'tool-ask_user',
  toolCallId,
  state: 'output-available',
  input: { questions: [{ header: 'Auth', question: 'Which?', options: [{ label: 'OAuth' }, { label: 'API key' }] }] },
  output: { answers: [{ header: 'Auth', question: 'Which?', selectedLabel: 'OAuth' }] },
} as UIMessage['parts'][number]);

const dbRow = (parts: UIMessage['parts'], overrides: Record<string, unknown> = {}) => {
  const id = (overrides.id as string) ?? 'msg-1';
  const role = (overrides.role as string) ?? 'assistant';
  uiMessagesById.set(id, { id, role: role as UIMessage['role'], parts });
  return {
    id,
    pageId: 'page-1',
    conversationId: 'conv-1',
    userId: null,
    role,
    content: '',
    toolCalls: null,
    toolResults: null,
    createdAt: new Date('2026-01-01'),
    isActive: true,
    editedAt: null,
    messageType: 'standard' as const,
    status: 'complete' as const,
    ...overrides,
  };
};

beforeEach(() => {
  selectRows = [];
  uiMessagesById.clear();
  saveMessageToDatabase.mockClear();
  saveGlobalAssistantMessageToDatabase.mockClear();
});

const pendingApprovalPart = (toolCallId: string): UIMessage['parts'][number] => ({
  type: 'tool-request_env_approval',
  toolCallId,
  state: 'input-available',
  input: { challengeId: 'ch_1' },
} as UIMessage['parts'][number]);

describe('GA wave 2 — the request_env_approval click resumes through the same merge, validated by ITS schema', () => {
  it('merges a well-formed outcome into the pending approval part and persists it', async () => {
    selectRows = [dbRow([pendingApprovalPart('a1')])];
    const output = { challengeId: 'ch_1', outcome: 'allowed', scope: '30d', exitCode: 0, stdout: 'ok', stderr: '', truncated: false };
    const result = await applyAskUserResultsToPageMessage({ messageId: 'msg-1', pageId: 'page-1', conversationId: 'conv-1', results: [{ toolCallId: 'a1', output }] });
    expect(result).toEqual({ merged: true });
    const saved = saveMessageToDatabase.mock.calls[0]![0] as { toolResults: Array<{ toolCallId: string; output: unknown; state: string }> };
    expect(saved.toolResults).toEqual([expect.objectContaining({ toolCallId: 'a1', output, state: 'output-available' })]);
  });

  it.each([
    { found: true, contentB64: 'cHJpdmF0ZSBmaWxl', truncated: false },
    { found: false },
  ])('persists the Allow-once read result with found=$found for the resumed assistant', async (read) => {
    selectRows = [dbRow([pendingApprovalPart('a1')])];
    const output = { challengeId: 'ch_1', outcome: 'allowed', scope: 'once', read };
    const merged = await applyAskUserResultsToPageMessage({
      messageId: 'msg-1', pageId: 'page-1', conversationId: 'conv-1', results: [{ toolCallId: 'a1', output }],
    });
    expect(merged).toEqual({ merged: true });
    expect(saveMessageToDatabase).toHaveBeenCalledWith(expect.objectContaining({
      toolResults: [expect.objectContaining({ toolCallId: 'a1', output, state: 'output-available' })],
    }));
  });

  it('rejects an output that is an ask_user answer shape, or an unknown outcome, and persists nothing', async () => {
    for (const output of [{ answers: [{ header: 'A', question: 'Q', selectedLabel: 'x' }] }, { challengeId: 'ch_1', outcome: 'sure' }, { dismissed: true, reason: 'x' }]) {
      selectRows = [dbRow([pendingApprovalPart('a1')])];
      const result = await applyAskUserResultsToPageMessage({ messageId: 'msg-1', pageId: 'page-1', conversationId: 'conv-1', results: [{ toolCallId: 'a1', output }] });
      expect(result).toEqual({ merged: false });
    }
    expect(saveMessageToDatabase).not.toHaveBeenCalled();
  });

  it('a new chat message DISMISSES pending ask_user questions but never a pending approval click (that is not a question prose can answer)', async () => {
    selectRows = [dbRow([pendingPart('q1'), pendingApprovalPart('a1')])];
    await dismissPendingAskUserForPageConversation({ pageId: 'page-1', conversationId: 'conv-1' });
    const saved = saveMessageToDatabase.mock.calls[0]![0] as { toolResults: Array<{ toolCallId: string }> };
    expect(saved.toolResults.map((r) => r.toolCallId)).toEqual(['q1']);
  });
});

describe('extractClientAskUserResults', () => {
  it('extracts output-available ask_user parts from a trailing assistant message', () => {
    const results = extractClientAskUserResults({
      id: 'm1',
      role: 'assistant',
      parts: [answeredPart('q1')],
    } as UIMessage);
    expect(results).toEqual([{ toolCallId: 'q1', output: { answers: [{ header: 'Auth', question: 'Which?', selectedLabel: 'OAuth' }] } }]);
  });

  it('returns empty for a non-assistant message', () => {
    expect(extractClientAskUserResults({ id: 'm1', role: 'user', parts: [] } as UIMessage)).toEqual([]);
  });

  it('returns empty when the ask_user part has no output yet', () => {
    const results = extractClientAskUserResults({
      id: 'm1',
      role: 'assistant',
      parts: [pendingPart('q1')],
    } as UIMessage);
    expect(results).toEqual([]);
  });
});

describe('applyAskUserResultsToPageMessage', () => {
  it('merges a valid answer into the pending part and persists an update', async () => {
    selectRows = [dbRow([pendingPart('q1')])];

    const result = await applyAskUserResultsToPageMessage({
      messageId: 'msg-1',
      pageId: 'page-1',
      conversationId: 'conv-1',
      results: [{ toolCallId: 'q1', output: { answers: [{ header: 'Auth', question: 'Which?', selectedLabel: 'OAuth' }] } }],
    });

    expect(result).toEqual({ merged: true });
    expect(saveMessageToDatabase).toHaveBeenCalledTimes(1);
    const call = saveMessageToDatabase.mock.calls[0][0];
    expect(call.messageId).toBe('msg-1');
    expect(call.role).toBe('assistant');
    const savedPart = call.uiMessage.parts.find((p: { toolCallId: string }) => p.toolCallId === 'q1');
    expect(savedPart.state).toBe('output-available');
    expect(savedPart.output).toEqual({ answers: [{ header: 'Auth', question: 'Which?', selectedLabel: 'OAuth' }] });
  });

  it('is idempotent: skips a toolCallId that is already answered', async () => {
    selectRows = [dbRow([answeredPart('q1')])];

    const result = await applyAskUserResultsToPageMessage({
      messageId: 'msg-1',
      pageId: 'page-1',
      conversationId: 'conv-1',
      results: [{ toolCallId: 'q1', output: { answers: [{ header: 'Auth', question: 'Which?', selectedLabel: 'API key' }] } }],
    });

    expect(result).toEqual({ merged: false });
    expect(saveMessageToDatabase).not.toHaveBeenCalled();
  });

  it('rejects an unknown toolCallId — no matching part to merge into', async () => {
    selectRows = [dbRow([pendingPart('q1')])];

    const result = await applyAskUserResultsToPageMessage({
      messageId: 'msg-1',
      pageId: 'page-1',
      conversationId: 'conv-1',
      results: [{ toolCallId: 'does-not-exist', output: { answers: [] } }],
    });

    expect(result).toEqual({ merged: false });
    expect(saveMessageToDatabase).not.toHaveBeenCalled();
  });

  it('rejects output that fails schema validation and does not persist it', async () => {
    selectRows = [dbRow([pendingPart('q1')])];

    const result = await applyAskUserResultsToPageMessage({
      messageId: 'msg-1',
      pageId: 'page-1',
      conversationId: 'conv-1',
      results: [{ toolCallId: 'q1', output: { junk: 'not a valid answer shape' } }],
    });

    expect(result).toEqual({ merged: false });
    expect(saveMessageToDatabase).not.toHaveBeenCalled();
  });

  it('no-ops when the row is not an assistant message', async () => {
    selectRows = [dbRow([pendingPart('q1')], { role: 'user' })];

    const result = await applyAskUserResultsToPageMessage({
      messageId: 'msg-1',
      pageId: 'page-1',
      conversationId: 'conv-1',
      results: [{ toolCallId: 'q1', output: { answers: [] } }],
    });

    expect(result).toEqual({ merged: false });
    expect(saveMessageToDatabase).not.toHaveBeenCalled();
  });

  it('no-ops when no row is found', async () => {
    selectRows = [];

    const result = await applyAskUserResultsToPageMessage({
      messageId: 'missing',
      pageId: 'page-1',
      conversationId: 'conv-1',
      results: [{ toolCallId: 'q1', output: { answers: [] } }],
    });

    expect(result).toEqual({ merged: false });
    expect(saveMessageToDatabase).not.toHaveBeenCalled();
  });

  it('preserves an interrupted row as interrupted — does not silently flip it back to complete', async () => {
    selectRows = [dbRow([pendingPart('q1')], { status: 'interrupted' })];

    const result = await applyAskUserResultsToPageMessage({
      messageId: 'msg-1',
      pageId: 'page-1',
      conversationId: 'conv-1',
      results: [{ toolCallId: 'q1', output: { answers: [{ header: 'Auth', question: 'Which?', selectedLabel: 'OAuth' }] } }],
    });

    expect(result).toEqual({ merged: true });
    expect(saveMessageToDatabase).toHaveBeenCalledTimes(1);
    expect(saveMessageToDatabase.mock.calls[0][0].status).toBe('interrupted');
  });

  it('persists a complete row as complete', async () => {
    selectRows = [dbRow([pendingPart('q1')], { status: 'complete' })];

    await applyAskUserResultsToPageMessage({
      messageId: 'msg-1',
      pageId: 'page-1',
      conversationId: 'conv-1',
      results: [{ toolCallId: 'q1', output: { answers: [{ header: 'Auth', question: 'Which?', selectedLabel: 'OAuth' }] } }],
    });

    expect(saveMessageToDatabase.mock.calls[0][0].status).toBe('complete');
  });
});

describe('dismissPendingAskUserForPageConversation', () => {
  it('synthesizes a dismissed result onto a still-pending ask_user call', async () => {
    selectRows = [dbRow([pendingPart('q1')])];

    await dismissPendingAskUserForPageConversation({ pageId: 'page-1', conversationId: 'conv-1' });

    expect(saveMessageToDatabase).toHaveBeenCalledTimes(1);
    const call = saveMessageToDatabase.mock.calls[0][0];
    const savedPart = call.uiMessage.parts.find((p: { toolCallId: string }) => p.toolCallId === 'q1');
    expect(savedPart.state).toBe('output-available');
    expect(savedPart.output).toEqual({ dismissed: true, reason: 'User replied in chat instead of selecting an option.' });
  });

  it('does nothing when there is no pending ask_user call', async () => {
    selectRows = [dbRow([answeredPart('q1')])];

    await dismissPendingAskUserForPageConversation({ pageId: 'page-1', conversationId: 'conv-1' });

    expect(saveMessageToDatabase).not.toHaveBeenCalled();
  });

  it('does nothing when no assistant message exists yet', async () => {
    selectRows = [];

    await dismissPendingAskUserForPageConversation({ pageId: 'page-1', conversationId: 'conv-1' });

    expect(saveMessageToDatabase).not.toHaveBeenCalled();
  });

  it('preserves an interrupted row as interrupted on dismiss', async () => {
    selectRows = [dbRow([pendingPart('q1')], { status: 'interrupted' })];

    await dismissPendingAskUserForPageConversation({ pageId: 'page-1', conversationId: 'conv-1' });

    expect(saveMessageToDatabase).toHaveBeenCalledTimes(1);
    expect(saveMessageToDatabase.mock.calls[0][0].status).toBe('interrupted');
  });
});
