/**
 * What the server does on the socket, exercised by feeding frames in and
 * watching what goes out. The session, the bridge, the meter and the hangup are
 * all fakes, so nothing here opens a connection or touches a ledger.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    realtime: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  },
}));

import { HANDOVER_FROM_MS, LAST_WORDS_WAIT_MS, startVoiceCallRuntime, TRANSCRIPT_WAIT_MS } from '../voice-call-runtime';
import type { RealtimeCallSession } from '../realtime-call-session';
import type { VoiceBridgeClient } from '../voice-bridge-client';
import { startCallMeter, type CallMeter, type CallMeterOptions } from '../call-metering';
import type { VoiceBridgeRequest } from '@pagespace/lib/realtime/voice-bridge-contract';

const SEED = [
  {
    type: 'conversation.item.create' as const,
    item: {
      type: 'message' as const,
      role: 'user' as const,
      content: [{ type: 'input_text' as const, text: 'earlier question' }],
    },
  },
];

function fakeSession(over: Partial<RealtimeCallSession> = {}) {
  const sent: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  let listener: ((event: unknown) => void) | undefined;
  let unsubscribed = false;
  const session: RealtimeCallSession & {
    sent: Record<string, unknown>[];
    updates: Record<string, unknown>[];
    emit: (event: unknown) => void;
    unsubscribed: () => boolean;
  } = {
    callId: 'rtc_1',
    userId: 'u1',
    conversationId: 'conv1',
    subscribe: (fn) => {
      listener = fn;
      return () => {
        unsubscribed = true;
      };
    },
    send: (event) => {
      (event.type === 'session.update' ? updates : sent).push(event);
    },
    end: vi.fn(),
    ended: false,
    ...over,
    sent,
    updates,
    emit: (event: unknown) => listener?.(event),
    unsubscribed: () => unsubscribed,
  };
  return session;
}

function fakeMeter() {
  return {
    record: vi.fn(),
    recordTranscription: vi.fn(),
    touch: vi.fn(),
    settle: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    billedDollars: 0,
    stopped: false,
    spend: { kind: 'personal' },
  } satisfies CallMeter;
}

/** Answers each hop as the web tier would: a tool result, or a recorded row. */
const defaultRespond = (
  request: VoiceBridgeRequest,
): Awaited<ReturnType<VoiceBridgeClient['send']>> =>
  request.kind === 'tool_started' || request.kind === 'tool_finished'
    ? { ok: true, kind: 'tool_activity', saved: true, messageId: 'm1', rev: 1 }
    : { ok: true, kind: 'tool', output: 'Two pages.', failed: false };

function fakeBridge(
  respond: (request: VoiceBridgeRequest) => Awaited<ReturnType<VoiceBridgeClient['send']>> = defaultRespond,
) {
  const requests: VoiceBridgeRequest[] = [];
  return {
    requests,
    /** The dispatch hop, found by kind — the thread record also uses this bridge. */
    dispatch: () => requests.find((r) => r.kind === 'tool'),
    ofKind: (kind: VoiceBridgeRequest['kind']) => requests.filter((r) => r.kind === kind),
    client: {
      send: vi.fn(async (request: VoiceBridgeRequest) => {
        requests.push(request);
        return respond(request);
      }),
    } as VoiceBridgeClient,
  };
}

const responseDone = (over: Record<string, unknown> = {}) => ({
  type: 'response.done',
  response: { output: [], ...over },
});

const toolCall = (over: Record<string, unknown> = {}) => ({
  type: 'function_call',
  name: 'list_pages',
  call_id: 'call_1',
  arguments: '{\n  "driveId": "d1"\n}',
  ...over,
});

/** Lets the runtime's un-awaited bridge work settle before assertions. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('startVoiceCallRuntime — seeding', () => {
  beforeEach(() => vi.clearAllMocks());

  it('given a seed, should send every item immediately', async () => {
    const session = fakeSession();
    startVoiceCallRuntime({
      session,
      bridge: fakeBridge().client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: SEED,
    });

    expect(session.sent).toEqual(SEED);
  });

  it('given an empty seed, should send nothing — a fresh conversation seeds nothing', () => {
    const session = fakeSession();
    startVoiceCallRuntime({
      session,
      bridge: fakeBridge().client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    expect(session.sent).toEqual([]);
  });
});

describe('startVoiceCallRuntime — showing the work in the thread', () => {
  it('should record the call as running BEFORE the tool answers, then as done', async () => {
    // The order is the feature: a row that only appears once the tool has
    // finished is a result, not a spinner, and the whole point is filling the
    // wait.
    const session = fakeSession();
    const bridge = fakeBridge();
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    const kinds = bridge.requests.map((r) => r.kind);
    expect(kinds.indexOf('tool_started')).toBeLessThan(kinds.indexOf('tool'));
    expect(kinds.indexOf('tool')).toBeLessThan(kinds.indexOf('tool_finished'));
  });

  it('should name the SAME row in both phases, so it converges instead of doubling', async () => {
    const session = fakeSession();
    const bridge = fakeBridge();
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    const [finished] = bridge.ofKind('tool_finished');
    expect(finished).toMatchObject({
      messageId: 'm1',
      toolCallId: 'call_1',
      output: 'Two pages.',
    });
  });

  it('should not delay the model behind the thread record', async () => {
    // The caller is already sitting through the tool. A row nobody is waiting
    // for must not be added to that wait.
    const session = fakeSession();
    let releaseRecord: () => void = () => {};
    const bridge = fakeBridge();
    const slow = new Promise<void>((resolve) => {
      releaseRecord = resolve;
    });
    const original = bridge.client.send;
    bridge.client.send = (async (request: VoiceBridgeRequest) => {
      if (request.kind === 'tool_started') await slow;
      return original(request);
    }) as VoiceBridgeClient['send'];

    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    // The model already has its answer while the record is still blocked.
    expect(session.sent[0]).toMatchObject({
      item: { type: 'function_call_output', output: 'Two pages.' },
    });
    expect(session.sent[1]).toEqual({ type: 'response.create' });
    releaseRecord();
  });

  it('given the hop itself failed, should record the call as an error', async () => {
    const session = fakeSession();
    const bridge = fakeBridge((request) =>
      request.kind === 'tool'
        ? { ok: false, error: 'Voice bridge is unreachable' }
        : { ok: true, kind: 'tool_activity', saved: true, messageId: 'm1', rev: 1 },
    );
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    const [finished] = bridge.ofKind('tool_finished') as { errorText?: string }[];
    expect(finished.errorText).toContain("couldn't run that");
  });

  it('given a tool that RAN and failed, should record an error rather than a result', async () => {
    // The sharp case. A tool that threw, was refused, or was called with bad
    // parameters still comes back over a perfectly healthy hop carrying a
    // speakable sentence — the model is blocked until it gets one. Reading
    // `ok` alone would file a permission error in the thread as a completed
    // call, rendered green.
    const session = fakeSession();
    const bridge = fakeBridge((request) =>
      request.kind === 'tool'
        ? { ok: true, kind: 'tool', output: "That didn't work: permission denied", failed: true }
        : { ok: true, kind: 'tool_activity', saved: true, messageId: 'm1', rev: 1 },
    );
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    expect(bridge.ofKind('tool_finished')[0]).toMatchObject({
      errorText: "That didn't work: permission denied",
    });
    // The model still gets its answer — it is blocked until it does.
    expect(session.sent[0]).toMatchObject({
      item: { output: "That didn't work: permission denied" },
    });
  });

  it('given a tool that succeeded, should record a result and no error', async () => {
    const session = fakeSession();
    const bridge = fakeBridge();
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    const [finished] = bridge.ofKind('tool_finished') as { errorText?: string }[];
    expect(finished.errorText).toBeUndefined();
  });

  it('given an UNBOUND call, should run the tool and record nothing', async () => {
    // No conversation means no thread to write into — a real, supported state.
    const session = fakeSession({ conversationId: undefined });
    const bridge = fakeBridge();
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    expect(bridge.ofKind('tool_started')).toEqual([]);
    expect(bridge.ofKind('tool_finished')).toEqual([]);
    expect(bridge.dispatch()).toBeDefined();
  });

  it('given the row could not be created, should not try to update one', async () => {
    const session = fakeSession();
    const bridge = fakeBridge((request) =>
      request.kind === 'tool_started'
        ? { ok: false, error: 'nope' }
        : request.kind === 'tool_finished'
          ? { ok: true, kind: 'tool_activity', saved: true, messageId: 'm1', rev: 1 }
          : { ok: true, kind: 'tool', output: 'Two pages.', failed: false },
    );
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    expect(bridge.ofKind('tool_finished')).toEqual([]);
    // And the turn is unharmed.
    expect(session.sent[1]).toEqual({ type: 'response.create' });
  });
});

describe('startVoiceCallRuntime — tool dispatch', () => {
  beforeEach(() => vi.clearAllMocks());

  it('given a function call, should dispatch it and answer with a STRING output then response.create', async () => {
    const session = fakeSession();
    const bridge = fakeBridge();
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    expect(bridge.dispatch()).toMatchObject({
      kind: 'tool',
      name: 'list_pages',
      argumentsJson: '{\n  "driveId": "d1"\n}',
      userId: 'u1',
      conversationId: 'conv1',
    });
    expect(session.sent[0]).toEqual({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: 'call_1', output: 'Two pages.' },
    });
    expect(typeof (session.sent[0].item as { output: unknown }).output).toBe('string');
    // Without this the model holds the result and never speaks.
    expect(session.sent[1]).toEqual({ type: 'response.create' });
  });

  it('SPEND-1 (partial) given a call spending in a drive, every tool dispatch carries that pinned source so tools spend it too', async () => {
    const session = fakeSession();
    const bridge = fakeBridge();
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: { ...fakeMeter(), spend: { kind: 'drive', driveId: 'drive-1', chosen: 'drive_wallet', conversationId: 'conv1' } },
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    expect(bridge.dispatch()).toMatchObject({ kind: 'tool', spend: { driveId: 'drive-1', chosen: 'drive_wallet' } });
  });

  it('SPEND-8 (partial) given a personal call, a tool dispatch names no drive', async () => {
    const session = fakeSession();
    const bridge = fakeBridge();
    startVoiceCallRuntime({ session, bridge: bridge.client, meter: fakeMeter(), secret: 'ek_1', seed: [] });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    expect(bridge.dispatch()).not.toHaveProperty('spend');
  });

  it('given the call context, should forward timezone and location so tools resolve "this page"', async () => {
    const session = fakeSession();
    const bridge = fakeBridge();
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
      timezone: 'America/New_York',
      locationContext: { currentPage: { id: 'p1', title: 'Notes', type: 'DOCUMENT', path: '/n' } },
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    expect(bridge.dispatch()).toMatchObject({
      timezone: 'America/New_York',
      locationContext: { currentPage: { id: 'p1' } },
    });
  });

  it('given TWO calls in one turn, should answer both and send exactly ONE response.create', async () => {
    // A response per output would have the model start speaking about the first
    // tool and interrupt itself when the second landed.
    const session = fakeSession();
    startVoiceCallRuntime({
      session,
      bridge: fakeBridge().client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(
      responseDone({ output: [toolCall(), toolCall({ call_id: 'call_2', name: 'read_page' })] }),
    );
    await flush();

    const outputs = session.sent.filter((event) => event.type === 'conversation.item.create');
    const creates = session.sent.filter((event) => event.type === 'response.create');
    expect(outputs).toHaveLength(2);
    expect(creates).toHaveLength(1);
  });

  it('given the bridge is down, should STILL answer the call so the model is never left waiting', async () => {
    const session = fakeSession();
    const bridge = fakeBridge(() => ({ ok: false, error: 'Voice bridge is unreachable' }));
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    expect(session.sent[0]).toMatchObject({
      item: { type: 'function_call_output', call_id: 'call_1' },
    });
    expect(typeof (session.sent[0].item as { output: unknown }).output).toBe('string');
    expect(session.sent[1]).toEqual({ type: 'response.create' });
  });

  it('given ONE answer that THROWS, should still send response.create for the rest of the turn', async () => {
    // `session.send` throws if the socket rejects a frame. Under `Promise.all`
    // the first such throw skipped the response.create below it, and the model
    // held a turn it never spoke — the one unrecoverable outcome.
    const session = fakeSession();
    let sends = 0;
    const sent: Record<string, unknown>[] = [];
    session.send = (event) => {
      if (event.type === 'session.update') return;
      sends += 1;
      if (sends === 1) throw new Error('socket rejected the frame');
      sent.push(event);
    };
    startVoiceCallRuntime({
      session,
      bridge: fakeBridge().client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(
      responseDone({ output: [toolCall(), toolCall({ call_id: 'call_2', name: 'read_page' })] }),
    );
    await flush();

    expect(sent).toContainEqual({ type: 'response.create' });
  });

  it('given an UNBOUND call, should still dispatch tools — with no conversation on the request', async () => {
    // A call with no thread still runs tools and still meters; it simply has
    // nowhere to write a transcript.
    const session = fakeSession({ conversationId: undefined });
    const bridge = fakeBridge();
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    expect(bridge.dispatch()).not.toHaveProperty('conversationId');
    expect(session.sent[1]).toEqual({ type: 'response.create' });
  });

  it('given an answer that throws a NON-Error, should still reach response.create', async () => {
    const session = fakeSession();
    let sends = 0;
    const sent: Record<string, unknown>[] = [];
    session.send = (event) => {
      if (event.type === 'session.update') return;
      sends += 1;
      if (sends === 1) throw 'socket string blip';
      sent.push(event);
    };
    startVoiceCallRuntime({
      session,
      bridge: fakeBridge().client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    expect(sent).toContainEqual({ type: 'response.create' });
  });

  it('given the session ENDED while the tools ran, should not ask a dead socket to respond', async () => {
    const session = fakeSession();
    const bridge = fakeBridge(() => {
      // The call ends mid-dispatch — the caller hung up while a tool was running.
      (session as { ended: boolean }).ended = true;
      return { ok: true, kind: 'tool', output: 'Two pages.', failed: false };
    });
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    expect(session.sent.filter((event) => event.type === 'response.create')).toHaveLength(0);
  });

  it('given the bridge REFUSES a transcript, should log the dropped row and carry on', async () => {
    const session = fakeSession();
    const bridge = fakeBridge((request) =>
      request.kind === 'transcript'
        ? { ok: false, error: 'Voice bridge is unreachable' }
        : { ok: true, kind: 'tool', output: 'ok', failed: false },
    );
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'hello there',
    });
    await flush();

    // A dropped transcript is a logged row, never a dropped call.
    expect(bridge.requests).toHaveLength(1);
    expect(session.ended).toBe(false);
  });

  it('given a transcript write that rejects with a NON-Error, should still not raise an unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);

    const session = fakeSession();
    const bridge = fakeBridge((request) => {
      if (request.kind === 'transcript') throw 'bridge string blip';
      return { ok: true, kind: 'tool', output: 'ok', failed: false };
    });
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'hello there',
    });
    await flush();

    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('given a transcript write that REJECTS, should log it rather than raise an unhandled rejection', async () => {
    // An unhandled rejection inside a socket event handler takes the process
    // down by default, which would drop every other live call in it.
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);

    const session = fakeSession();
    const bridge = fakeBridge((request) => {
      if (request.kind === 'transcript') throw new Error('bridge exploded');
      return { ok: true, kind: 'tool', output: 'ok', failed: false };
    });
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'hello there',
    });
    await flush();

    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('given a response with no tool calls, should send nothing back', async () => {
    const session = fakeSession();
    startVoiceCallRuntime({
      session,
      bridge: fakeBridge().client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone());
    await flush();

    expect(session.sent).toEqual([]);
  });
});

describe('startVoiceCallRuntime — transcripts', () => {
  beforeEach(() => vi.clearAllMocks());

  it('given a user transcript, should persist it as a user turn', async () => {
    const session = fakeSession();
    const bridge = fakeBridge(() => ({ ok: true, kind: 'transcript', saved: true, messageId: 'm1', rev: 2 }));
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'where are my notes?',
    });
    await flush();

    expect(bridge.requests[0]).toMatchObject({
      kind: 'transcript',
      role: 'user',
      text: 'where are my notes?',
      conversationId: 'conv1',
    });
  });

  it('given an assistant transcript, should persist it as an assistant turn', async () => {
    const session = fakeSession();
    const bridge = fakeBridge(() => ({ ok: true, kind: 'transcript', saved: true, messageId: 'm1', rev: 2 }));
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit({ type: 'response.output_audio_transcript.done', transcript: 'In your Inbox.' });
    await flush();

    expect(bridge.requests[0]).toMatchObject({ kind: 'transcript', role: 'assistant' });
  });

  it('given a call that ends mid-sentence, should save what was said so far, once, marked as cut off', async () => {
    const session = fakeSession();
    const bridge = fakeBridge(() => ({ ok: true, kind: 'transcript', saved: true, messageId: 'm1', rev: 2 }));
    const runtime = startVoiceCallRuntime({ session, bridge: bridge.client, meter: fakeMeter(), secret: 'ek_1', seed: [], hangUp: async () => true });
    const assistant = (kind: 'delta' | 'done', item_id: string, text: string) =>
      session.emit({ type: `response.output_audio_transcript.${kind}`, item_id, [kind === 'delta' ? 'delta' : 'transcript']: text });

    assistant('delta', 'a', 'Hello.');
    assistant('done', 'a', 'Hello.');
    session.emit({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'u', delta: 'And the pl' });
    assistant('delta', 'b', 'First ');
    assistant('delta', 'b', 'we');
    await Promise.all([runtime.stop('call_ended'), runtime.stop('duration_cap')]);
    expect(session.unsubscribed()).toBe(true);

    expect(bridge.ofKind('transcript').map((sent) => sent.kind === 'transcript' && [sent.role, sent.text, sent.cutOff])).toEqual([
      ['assistant', 'Hello.', undefined], ['user', 'And the pl', true], ['assistant', 'First we', true],
    ]);
  });

  it('given a turn still being saved as the call ends, should save the next one after it, and stop once both are', async () => {
    const session = fakeSession();
    const sent: string[] = [];
    let answer = () => {};
    const send = vi.fn(async (request: { kind: string; text?: string }) => {
      sent.push(request.text ?? request.kind);
      if (request.text === 'What next?') await new Promise<void>((resolve) => { answer = resolve; });
      return { ok: true, kind: 'transcript', saved: true, messageId: 'm1', rev: 2 };
    });
    const runtime = startVoiceCallRuntime({ session, bridge: { send } as unknown as ReturnType<typeof fakeBridge>['client'], meter: fakeMeter(), secret: 'ek_1', seed: [], hangUp: async () => true });

    session.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u', transcript: 'What next?' });
    session.emit({ type: 'response.output_audio_transcript.delta', item_id: 'a', delta: 'First' });
    let stopped = false;
    const stopping = runtime.stop('call_ended').then(() => { stopped = true; });
    await flush();
    expect([sent, stopped]).toEqual([['What next?'], false]);
    answer();
    await stopping;
    expect(sent).toEqual(['What next?', 'First']);
  });

  it('given an UNBOUND call, should skip persistence without failing the call', async () => {
    // Binding state must never gate a call: it still runs tools and still meters.
    const session = fakeSession({ conversationId: undefined });
    const bridge = fakeBridge();
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'hello',
    });
    await flush();

    expect(bridge.requests.filter((request) => request.kind === 'transcript')).toEqual([]);
  });
});

describe('startVoiceCallRuntime — writing down what the person says', () => {
  beforeEach(() => vi.clearAllMocks());

  /** A call whose saves are listed as `role: text`, tool rows and notes by name, and whose timers fire by hand. */
  const spokenCall = <M extends CallMeter = ReturnType<typeof fakeMeter>>(over: Partial<RealtimeCallSession> = {}, meter: M = fakeMeter() as unknown as M) => {
    const session = fakeSession(over);
    const saved: string[] = [];
    const bridge = fakeBridge((request) => {
      if (request.kind === 'transcript') saved.push(`${request.role}: ${request.text}`);
      else if (request.kind === 'transcript_missing') saved.push(request.refused ? 'not written down (refused)' : 'not written down');
      else if (request.kind === 'tool_started') saved.push(`tool: ${request.name}`);
      if (request.kind === 'transcript_missing') return { ok: true, kind: 'transcript_missing', saved: true };
      return request.kind === 'transcript' ? { ok: true, kind: 'transcript', saved: true, messageId: 'm1', rev: 1 } : defaultRespond(request);
    });
    const timers = new Map<number, { fn: () => void; ms: number }>();
    const runtime = startVoiceCallRuntime({
      session, bridge: bridge.client, meter, secret: 'ek_1', seed: SEED, hangUp: async () => true,
      setTimeoutFn: ((fn: () => void, ms: number) => { const id = timers.size + 1; timers.set(id, { fn, ms }); return id; }) as unknown as typeof setTimeout,
      clearTimeoutFn: ((id: number) => { timers.delete(id); }) as unknown as typeof clearTimeout,
    });
    const event = (type: string, fields: Record<string, unknown> = {}) => session.emit({ type, ...fields });
    return {
      session, saved, meter, runtime, timers, event,
      accept: () => event('session.updated'),
      refuse: () => event('error', { error: { event_id: session.updates[0]?.event_id, type: 'invalid_request_error', code: 'invalid_model', message: 'quotes the request' } }),
      spoke: (item_id: string) => event('input_audio_buffer.committed', { item_id }),
      heard: (item_id: string, transcript: string, usage: unknown = { type: 'duration', seconds: 3 }) =>
        event('conversation.item.input_audio_transcription.completed', { item_id, transcript, usage }),
      failed: (item_id: string) => event('conversation.item.input_audio_transcription.failed', { item_id, error: { code: 'x' } }),
      replied: (item_id: string, transcript: string) => event('response.output_audio_transcript.done', { item_id, transcript }),
      fire: (ms: number) => { for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.fn(); } },
    };
  };

  it('given a call with a chat, should ask for it in an update of its own that names nothing else', () => {
    expect(spokenCall().session.updates).toEqual([{
      type: 'session.update',
      event_id: expect.any(String),
      session: { type: 'realtime', audio: { input: { transcription: { model: 'gpt-transcribe' } } } },
    }]);
  });

  it('given a call with no chat to save into, should not ask, nor pay, for it', () => {
    expect(spokenCall({ conversationId: undefined }).session.updates).toEqual([]);
  });

  it('given words that arrive after the reply, and turns out of order, should save them as they were spoken, once each', async () => {
    const call = spokenCall();
    call.accept();
    call.spoke('u1');
    call.replied('a1', 'In your Inbox.');
    call.spoke('u2');
    call.heard('u2', 'And the plan?');
    call.replied('a2', 'Next to it.');
    await flush();
    expect(call.saved).toEqual([]);

    call.heard('u1', 'Where are my notes?');
    call.heard('u1', 'Where are my notes?');
    call.replied('a1', 'In your Inbox.');
    await flush();
    expect(call.saved).toEqual(['user: Where are my notes?', 'assistant: In your Inbox.', 'user: And the plan?', 'assistant: Next to it.']);
  });

  it('given a tool the words asked for, should run it at once and save its row below them', async () => {
    const call = spokenCall();
    call.accept();
    call.spoke('u1');
    call.session.emit(responseDone({ output: [toolCall()] }));
    await flush();
    expect(call.session.sent).toContainEqual({ type: 'response.create' });
    expect(call.saved).toEqual([]);

    call.heard('u1', 'List my pages.');
    await flush();
    expect(call.saved).toEqual(['user: List my pages.', 'tool: list_pages']);
  });

  it('given a finished transcription, should charge the audio its event reports, by item', () => {
    const call = spokenCall();
    call.heard('u1', 'Hi.', { type: 'duration', seconds: 3 });
    call.heard('u2', '', { type: 'duration', seconds: 1.5 });
    expect(call.meter.recordTranscription.mock.calls).toEqual([['u1', 3], ['u2', 1.5]]);
  });

  it.each([
    ['no usage', null], ['usage in tokens', { type: 'tokens', total_tokens: 9 }], ['no seconds', { type: 'duration' }],
  ])('given %s, should charge nothing and log it without the words', async (_label, usage) => {
    const { loggers } = await import('@pagespace/lib/logging/logger-config');
    const call = spokenCall();
    call.heard('u1', 'My secret plan', usage);
    expect(call.meter.recordTranscription).not.toHaveBeenCalled();
    expect(loggers.realtime.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(loggers.realtime.warn).mock.calls)).not.toContain('secret');
  });

  it('given the provider refuses, should keep the call, log the code only, and note it in the chat once', async () => {
    const { loggers } = await import('@pagespace/lib/logging/logger-config');
    const call = spokenCall();
    call.spoke('u1');
    call.refuse();
    call.replied('a1', 'Hello.');
    call.spoke('u2');
    call.replied('a2', 'Still here.');
    await flush();
    expect(call.saved).toEqual(['not written down (refused)', 'assistant: Hello.', 'assistant: Still here.']);
    expect(call.session.end).not.toHaveBeenCalled();
    expect(vi.mocked(loggers.realtime.warn).mock.calls).toEqual([[expect.any(String), { callId: 'rtc_1', code: 'invalid_model' }]]);
  });

  it('given an error that answers something else, should not take it for a refusal', async () => {
    const call = spokenCall();
    call.event('error', { error: { event_id: 'other', code: 'nope' } });
    call.accept();
    call.spoke('u1');
    call.heard('u1', 'Hi.');
    await flush();
    expect(call.saved).toEqual(['user: Hi.']);
  });

  it('given transcriptions that fail, should note it once in the first one’s place and keep every reply', async () => {
    const call = spokenCall();
    call.accept();
    call.spoke('u1');
    call.replied('a1', 'Hello.');
    call.failed('u1');
    call.spoke('u2');
    call.failed('u2');
    call.replied('a2', 'Yes.');
    await flush();
    expect(call.saved).toEqual(['not written down', 'assistant: Hello.', 'assistant: Yes.']);
  });

  it('given it was accepted but no words arrive, should stop waiting, say so, and save the reply', async () => {
    const call = spokenCall();
    call.accept();
    call.spoke('u1');
    call.replied('a1', 'Hello.');
    call.fire(TRANSCRIPT_WAIT_MS);
    await flush();
    expect(call.saved).toEqual(['not written down', 'assistant: Hello.']);

    call.heard('u1', 'Too late.');
    await flush();
    expect(call.saved).toHaveLength(2);
    expect(call.meter.recordTranscription).toHaveBeenCalledWith('u1', 3);
  });

  it('given silence taken for speech, should save nothing and note nothing', async () => {
    const call = spokenCall();
    call.accept();
    call.spoke('u1');
    call.heard('u1', '');
    call.replied('a1', 'Hello?');
    await flush();
    expect(call.saved).toEqual(['assistant: Hello?']);
  });

  it('given a limit ends the call, should wait for the last words, charge them, and start no more tools', async () => {
    const call = spokenCall();
    call.accept();
    call.spoke('u1');
    const stopping = call.runtime.stop('duration_cap');
    await flush();
    expect(call.meter.stop).not.toHaveBeenCalled();
    call.session.emit(responseDone({ output: [toolCall()] }));
    call.heard('u1', 'One last thing.');
    await stopping;
    expect(call.saved).toEqual(['user: One last thing.']);
    expect(call.meter.recordTranscription.mock.invocationCallOrder[0]).toBeLessThan(call.meter.stop.mock.invocationCallOrder[0]);
    expect(call.timers.size).toBe(0);
  });

  it('given credit runs out just after someone spoke, should charge what still arrives to the call’s own wallet', async () => {
    let holds = 0;
    const charges: Record<string, unknown>[] = [];
    let ending: Promise<void> | undefined;
    const started = await startCallMeter({
      callId: 'rtc_1', userId: 'u1', conversationId: 'conv1', tier: 'pro', model: 'gpt-realtime-2.1',
      spend: { kind: 'drive', driveId: 'd1', chosen: 'drive_wallet' },
      gate: (async () => (++holds === 1
        ? { allowed: true, reason: 'ok', holdId: 'hold-1', walletId: 'w-drive', spendSource: 'drive_wallet' }
        : { allowed: false, reason: 'source_refused' })) as unknown as CallMeterOptions['gate'],
      track: (async (charge: Record<string, unknown>) => { charges.push(charge); return { persisted: true, creditsSettled: true }; }) as unknown as CallMeterOptions['track'],
      release: async () => {},
      onLimit: (reason) => { ending = call.runtime.stop(reason); },
    });
    if (!started.ok) throw new Error('the call did not start');
    const call = spokenCall({}, started.meter);
    const usage = { input_tokens: 10, output_tokens: 5, input_token_details: { audio_tokens: 10 }, output_token_details: { audio_tokens: 5 } };
    call.accept();
    call.session.emit(responseDone({ usage }));
    call.spoke('u1');
    await started.meter.settle();
    expect(ending).toBeDefined();

    call.session.emit(responseDone({ usage }));
    call.heard('u1', 'One last thing.');
    await ending;
    expect(charges.map(({ model, holdId, walletId }) => ({ model, holdId, walletId }))).toEqual([
      { model: 'gpt-realtime-2.1', holdId: 'hold-1', walletId: 'w-drive' },
      { model: 'gpt-realtime-2.1', holdId: undefined, walletId: 'w-drive' },
      { model: 'gpt-transcribe', holdId: undefined, walletId: 'w-drive' },
    ]);
    expect(call.saved).toEqual(['user: One last thing.']);
  });

  it('given a turn whose other events were lost, should still stop waiting for it', async () => {
    const call = spokenCall();
    call.accept();
    call.event('conversation.item.input_audio_transcription.delta', { item_id: 'u1', delta: 'Where are' });
    call.replied('a1', 'In your Inbox.');
    await flush();
    expect(call.saved).toEqual([]);
    call.fire(TRANSCRIPT_WAIT_MS);
    await flush();
    expect(call.saved).toEqual(['user: Where are', 'assistant: In your Inbox.']);
  });

  it.each([
    ['a limit cuts someone off while they speak, should note it', 'duration_cap', 0, ['not written down']],
    ['the next call takes over just before the limit while they speak, should note it', 'call_ended', HANDOVER_FROM_MS, ['not written down']],
    ['someone hangs up while speaking, should note nothing', 'call_ended', HANDOVER_FROM_MS - 1, []],
  ] as const)('given %s', async (_label, reason, after, saved) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const call = spokenCall();
    call.accept();
    call.event('input_audio_buffer.speech_started', { item_id: 'u1' });
    now.mockReturnValue(1_000 + after);
    await call.runtime.stop(reason);
    now.mockRestore();
    expect(call.saved).toEqual(saved);
  });

  it('given words that arrive although the event that takes them was lost, should not note them as lost too', async () => {
    const call = spokenCall();
    call.accept();
    call.event('input_audio_buffer.speech_started', { item_id: 'u1' });
    call.heard('u1', 'Hi.');
    await call.runtime.stop('duration_cap');
    expect(call.saved).toEqual(['user: Hi.']);
  });

  it('given the last words do not come, should wait only so long', async () => {
    const call = spokenCall();
    call.accept();
    call.spoke('u1');
    const stopping = call.runtime.stop('idle_timeout');
    await flush();
    call.fire(LAST_WORDS_WAIT_MS);
    await stopping;
    expect(call.saved).toEqual(['not written down']);
    expect(call.session.end).toHaveBeenCalled();
  });

  it('given the person hangs up, should not wait for words a closed socket cannot bring', async () => {
    const call = spokenCall({ ended: true });
    call.accept();
    call.spoke('u1');
    await call.runtime.stop('call_ended');
    expect(call.saved).toEqual(['not written down']);
  });
});

describe('startVoiceCallRuntime — metering', () => {
  beforeEach(() => vi.clearAllMocks());

  it('given a response with usage, should record it', async () => {
    const session = fakeSession();
    const meter = fakeMeter();
    startVoiceCallRuntime({
      session,
      bridge: fakeBridge().client,
      meter,
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ usage: { input_tokens: 7, output_tokens: 3 } }));

    expect(meter.record).toHaveBeenCalledWith({ input_tokens: 7, output_tokens: 3 });
  });

  it('given a response that BOTH carries usage and asks for a tool, should record the usage too', async () => {
    const session = fakeSession();
    const meter = fakeMeter();
    startVoiceCallRuntime({
      session,
      bridge: fakeBridge().client,
      meter,
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()], usage: { input_tokens: 7 } }));
    await flush();

    expect(meter.record).toHaveBeenCalledWith({ input_tokens: 7 });
  });

  it('given conversational activity, should keep the idle timer alive', () => {
    const session = fakeSession();
    const meter = fakeMeter();
    startVoiceCallRuntime({
      session,
      bridge: fakeBridge().client,
      meter,
      secret: 'ek_1',
      seed: [],
    });

    session.emit({ type: 'input_audio_buffer.speech_started' });

    expect(meter.touch).toHaveBeenCalled();
  });

  it('given only housekeeping frames, should NOT count them as activity', () => {
    // Otherwise the idle reaper is permanently unreachable — an abandoned call
    // still receives rate-limit updates.
    const session = fakeSession();
    const meter = fakeMeter();
    startVoiceCallRuntime({
      session,
      bridge: fakeBridge().client,
      meter,
      secret: 'ek_1',
      seed: [],
    });

    session.emit({
      type: 'rate_limits.updated',
      rate_limits: [{ name: 'tokens', limit: 40000, remaining: 100 }],
    });

    expect(meter.touch).not.toHaveBeenCalled();
  });

  it('given a malformed frame, should not throw into the socket', () => {
    const session = fakeSession();
    startVoiceCallRuntime({
      session,
      bridge: fakeBridge().client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    expect(() => session.emit(undefined)).not.toThrow();
    expect(() => session.emit('a string')).not.toThrow();
    expect(() => session.emit({ type: 42 })).not.toThrow();
  });
});

describe('startVoiceCallRuntime — teardown', () => {
  beforeEach(() => vi.clearAllMocks());

  it('given a limit was hit, should settle the meter, hang up the BROWSER, then end the session', async () => {
    // Closing our own socket does not end the caller's WebRTC session; without
    // the hangup, every limit would be half a limit.
    const order: string[] = [];
    const session = fakeSession({ end: vi.fn(() => order.push('end')) });
    const meter = fakeMeter();
    meter.stop = vi.fn(async () => {
      order.push('meter');
    });
    const hangUp = vi.fn(async () => {
      order.push('hangup');
      return true;
    });

    const runtime = startVoiceCallRuntime({
      session,
      bridge: fakeBridge().client,
      meter,
      secret: 'ek_secret',
      seed: [],
      hangUp,
    });

    await runtime.stop('duration_cap');

    expect(order).toEqual(['meter', 'hangup', 'end']);
    expect(hangUp).toHaveBeenCalledWith('rtc_1', 'ek_secret');
    expect(meter.stop).toHaveBeenCalledWith('duration_cap');
  });

  it("given our attached socket closed, should STILL hang up — that does not prove the browser's call ended", async () => {
    // 'call_ended' is the reason `onClosed` reports for every attached-socket
    // close, including a network drop, a process shutdown and the one-hour
    // socket backstop. None of those touch the browser's independent WebRTC
    // session, so skipping the hangup here left a live, unmetered call up.
    const hangUp = vi.fn(async () => true);
    const runtime = startVoiceCallRuntime({
      session: fakeSession(),
      bridge: fakeBridge().client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
      hangUp,
    });

    await runtime.stop('call_ended');

    expect(hangUp).toHaveBeenCalledWith('rtc_1', 'ek_1');
  });

  it('should stop listening on teardown', async () => {
    const session = fakeSession();
    const runtime = startVoiceCallRuntime({
      session,
      bridge: fakeBridge().client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
      hangUp: vi.fn(async () => true),
    });

    await runtime.stop('call_ended');

    expect(session.unsubscribed()).toBe(true);
  });

  it('should be idempotent — a call torn down twice settles once', async () => {
    const meter = fakeMeter();
    const runtime = startVoiceCallRuntime({
      session: fakeSession(),
      bridge: fakeBridge().client,
      meter,
      secret: 'ek_1',
      seed: [],
      hangUp: vi.fn(async () => true),
    });

    await Promise.all([runtime.stop('idle_timeout'), runtime.stop('call_ended')]);

    expect(meter.stop).toHaveBeenCalledTimes(1);
    expect(meter.stop).toHaveBeenCalledWith('idle_timeout');
  });
});

describe('startVoiceCallRuntime — the bound assistant', () => {
  beforeEach(() => vi.clearAllMocks());

  it('should echo the assistant on every tool dispatch', async () => {
    // The web tier holds no per-call state, so this process is the only one
    // that remembers which agent the call belongs to. Dropping it means the
    // tool runs as the caller, with the caller's broader reach.
    const assistant = {
      agentPageId: 'agent1',
      agentTitle: 'Release Notes Bot',
      enabledTools: ['read_page'],
    };
    const session = fakeSession();
    const bridge = fakeBridge();
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
      assistant,
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    expect(bridge.requests[0]).toMatchObject({ assistant });
  });

  it('given no assistant, should omit the field rather than send an empty one', async () => {
    const session = fakeSession();
    const bridge = fakeBridge();
    startVoiceCallRuntime({
      session,
      bridge: bridge.client,
      meter: fakeMeter(),
      secret: 'ek_1',
      seed: [],
    });

    session.emit(responseDone({ output: [toolCall()] }));
    await flush();

    expect(bridge.requests[0]).not.toHaveProperty('assistant');
  });
});

describe('startVoiceCallRuntime — a failing meter settle', () => {
  beforeEach(() => vi.clearAllMocks());

  it('should STILL hang up and end the session, rather than leave a live unmetered call', async () => {
    // Awaiting the settle first is right — the final window is usually the most
    // expensive part of the call — but it must not be able to block the
    // teardown it precedes.
    const meter = fakeMeter();
    meter.stop = vi.fn(async () => {
      throw new Error('ledger unreachable');
    });
    const hangUp = vi.fn(async () => true);
    const session = fakeSession();
    const runtime = startVoiceCallRuntime({
      session,
      bridge: fakeBridge().client,
      meter,
      secret: 'ek_1',
      seed: [],
      hangUp,
    });

    await expect(runtime.stop('credit_exhausted')).resolves.toBeUndefined();

    expect(hangUp).toHaveBeenCalledWith('rtc_1', 'ek_1');
    expect(session.end).toHaveBeenCalledWith('credit_exhausted');
  });

  it('should not let the rejection escape into the void stop() callers', async () => {
    // attach-handler fires `void runtime?.stop(...)`; an unhandled rejection
    // there takes the process down and every other live call with it.
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);

    const meter = fakeMeter();
    meter.stop = vi.fn(async () => {
      throw 'ledger string blip';
    });
    const runtime = startVoiceCallRuntime({
      session: fakeSession(),
      bridge: fakeBridge().client,
      meter,
      secret: 'ek_1',
      seed: [],
      hangUp: vi.fn(async () => true),
    });

    void runtime.stop('call_ended');
    await flush();

    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});
