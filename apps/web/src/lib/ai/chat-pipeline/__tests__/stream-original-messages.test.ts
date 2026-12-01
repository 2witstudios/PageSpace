import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import { uiStreamOriginalMessages } from '../stream-original-messages';

// ============================================================================
// CHAT-8 — an ask_user resume must not copy the paused message into the new reply.
//
// On a resume the client answered a pending ask_user question; the server merges the answer
// into the PAUSED assistant row and then runs a new turn whose reply is saved under a fresh
// `serverAssistantMessageId`. History comes from the database, so its last message is that
// paused assistant row.
//
// AI SDK 6 (`handleUIMessageStreamFinish`): when `originalMessages` ends with an assistant
// message, the stream is a CONTINUATION of it — the reduction starts from a clone of that
// message (its parts included) and the `start` chunk is stamped with ITS id. Both turns persist
// `responseMessage.parts` under `serverAssistantMessageId` in `onFinish`, so the new row would
// carry a full copy of the paused message's parts, ahead of the new ones.
//
// These run the REAL `createUIMessageStream`, the same call both strategies make, with the
// same shape of writer traffic `runAgentWithRetry` produces (a bare `start`, then content).
// ============================================================================

const SERVER_ID = 'server-assistant-id';

const history: UIMessage[] = [
  { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Pick one' }] },
  {
    id: 'paused-assistant',
    role: 'assistant',
    parts: [
      { type: 'text', text: 'Which option?' },
      {
        type: 'tool-ask_user',
        toolCallId: 'call-1',
        state: 'output-available',
        input: { question: 'A or B?' },
        output: { answer: 'B' },
      },
    ] as UIMessage['parts'],
  },
];

async function runTurn(originalMessages: UIMessage[]) {
  let finished: { responseMessage: UIMessage; isContinuation: boolean } | undefined;
  const startIds: (string | undefined)[] = [];
  const stream = createUIMessageStream({
    originalMessages,
    generateId: () => SERVER_ID,
    execute: ({ writer }) => {
      // What `runAgentWithRetry` writes: a bare start, then the model's content.
      writer.write({ type: 'start' });
      writer.write({ type: 'text-start', id: 't1' });
      writer.write({ type: 'text-delta', id: 't1', delta: 'You picked B.' });
      writer.write({ type: 'text-end', id: 't1' });
      writer.write({ type: 'finish' });
    },
    onFinish: ({ responseMessage, isContinuation }) => {
      finished = { responseMessage, isContinuation };
    },
  });
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value as UIMessageChunk;
    if (chunk.type === 'start') startIds.push(chunk.messageId);
  }
  // onFinish runs on flush.
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (!finished) throw new Error('onFinish never ran');
  return { ...finished, startIds };
}

describe('CHAT-8 — ask_user resume continuation', () => {
  it('PROOF: raw DB history ending in the paused row makes the SDK continue it, copying its parts', async () => {
    const { responseMessage, isContinuation, startIds } = await runTurn(history);

    // The bug, as the SDK behaves: the reply IS the paused message, extended.
    expect(isContinuation).toBe(true);
    expect(responseMessage.id).toBe('paused-assistant');
    expect(startIds).toEqual(['paused-assistant']);
    expect(responseMessage.parts.map((p) => p.type)).toEqual(['text', 'tool-ask_user', 'text']);
  });

  it('given the resume history through uiStreamOriginalMessages, should start a NEW message holding only the new parts', async () => {
    const { responseMessage, isContinuation, startIds } = await runTurn(uiStreamOriginalMessages(history));

    expect(isContinuation).toBe(false);
    expect(responseMessage.id).toBe(SERVER_ID);
    // The start frame names the row the turn saves under — the same id the envelope states.
    expect(startIds).toEqual([SERVER_ID]);
    expect(responseMessage.parts).toEqual([{ type: 'text', text: 'You picked B.', state: 'done' }]);
  });

  it('given a normal turn (history ends with the user message), should leave the history untouched', () => {
    const userLast = history.slice(0, 1);
    expect(uiStreamOriginalMessages(userLast)).toBe(userLast);
  });

  it('given several trailing assistant rows (a resume after an interrupted run), should drop them all', () => {
    const interrupted: UIMessage = { id: 'interrupted', role: 'assistant', parts: [{ type: 'text', text: 'partial' }] };
    expect(uiStreamOriginalMessages([...history, interrupted]).map((m) => m.id)).toEqual(['u1']);
  });

  it('both strategies hand createUIMessageStream the trimmed history, never the raw one', () => {
    for (const file of ['page-chat-turn.ts', 'global-chat-turn.ts']) {
      const source = readFileSync(join(__dirname, '..', file), 'utf8');
      const call = source.slice(source.indexOf('createUIMessageStream({'));
      expect(call.slice(0, 400), file).toMatch(/originalMessages: uiStreamOriginalMessages\(sanitizedMessages\)/);
    }
  });
});
