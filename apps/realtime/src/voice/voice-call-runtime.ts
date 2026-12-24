/**
 * WHAT THE SERVER DOES WHILE IT IS ON THE CALL.
 *
 * C-A got us onto the socket and holds it open. This is everything that
 * happens on it: the session is seeded from the bound conversation, tool calls
 * are dispatched and answered, both sides of the exchange are written into that
 * conversation as ordinary messages, and every response's usage is metered.
 *
 * These are one module rather than four because they are one event loop. They
 * consume the same frames, in the same order, from the same subscription — a
 * `response.done` carries a tool call AND the usage for the turn that produced
 * it, and the same silence that means "no transcript to write" also means "the
 * idle timer should be running". Split apart, each would need its own copy of
 * the frame plumbing and its own theory of when the call ended.
 *
 * The module owns no connection and no registry entry. It takes a
 * `RealtimeCallSession`, subscribes, and sends client events back — the seam
 * `realtime-call-session.ts` documents as belonging to exactly this layer.
 */

import { loggers } from '@pagespace/lib/logging/logger-config';
import {
  buildFunctionOutput,
  extractFunctionCalls,
  extractRateLimits,
  extractTranscript,
  extractUsage,
  RESPONSE_CREATE,
  trackUnfinishedTranscripts,
  CALL_HANDOVER_LEAD_MS,
  buildTranscriptionUpdate,
  extractErrorCodeFor,
  extractTranscriptionUsage,
  transcriptRoleOf,
  type FunctionCall,
  type TranscriptEntry,
  type UnfinishedTranscripts,
} from '@pagespace/lib/realtime/voice-events';
import type {
  RealtimeAttachPayload,
  RealtimeSeedEventWire,
  VoiceAssistant,
  VoiceLocationContext,
} from '@pagespace/lib/realtime/voice-bridge-contract';
import type { RealtimeCallSession } from './realtime-call-session';
import type { VoiceBridgeClient } from './voice-bridge-client';
import type { CallMeter, MeterStopReason } from './call-metering';
import { hangUpCall } from './call-hangup';
import { REALTIME_MAX_SESSION_SECONDS } from '@pagespace/lib/billing/credit-pricing';
import { CALL_TRANSCRIPTION_MODEL } from '@pagespace/lib/monitoring/voice-pricing';
import { createTurnOrder, type FillTurn } from './turn-order';

type Role = TranscriptEntry['role'];

type Turn = {
  readonly role: Role;
  readonly itemId: string | undefined;
  readonly fill: FillTurn;
  done: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

/** Names our request, so the answer to it is told apart from any other error. */
const TRANSCRIPTION_EVENT_ID = 'pagespace_transcription';

/** How long a reply waits for the words it answers before it is saved without them. */
export const TRANSCRIPT_WAIT_MS = 20_000;

/** How long an ending call waits for the last words said, while the provider can still send them. */
export const LAST_WORDS_WAIT_MS = 2_000;

/** From here on, a call that closes was most likely replaced by the browser's next one. */
export const HANDOVER_FROM_MS = REALTIME_MAX_SESSION_SECONDS * 1000 - CALL_HANDOVER_LEAD_MS;

/**
 * Events that mean a human is still in the room.
 *
 * NOT "any inbound frame": `rate_limits.updated` and other housekeeping arrive
 * on a call nobody is participating in, and treating them as activity would
 * make the idle reaper permanently unreachable — which is the failure mode it
 * exists to prevent.
 */
const ACTIVITY_EVENTS = new Set([
  'input_audio_buffer.speech_started',
  'input_audio_buffer.committed',
  'conversation.item.input_audio_transcription.completed',
  'response.done',
]);

const itemIdOf = (event: unknown): string | undefined => {
  const itemId = (event as { item_id?: unknown } | null)?.item_id;
  return typeof itemId === 'string' && itemId.length > 0 ? itemId : undefined;
};

const eventType = (event: unknown): string | undefined => {
  if (typeof event !== 'object' || event === null) return undefined;
  const type = (event as { type?: unknown }).type;
  return typeof type === 'string' ? type : undefined;
};

export type VoiceCallRuntimeOptions = {
  readonly session: RealtimeCallSession;
  readonly bridge: VoiceBridgeClient;
  readonly meter: CallMeter;
  /** That call's own ephemeral secret — the only credential this process holds. */
  readonly secret: string;
  readonly seed: readonly RealtimeSeedEventWire[];
  /** The calling credential's ceremony evidence, echoed on every hop to web (SEC-2/3). */
  readonly authentication: RealtimeAttachPayload['authentication'];
  readonly timezone?: string;
  readonly locationContext?: VoiceLocationContext;
  /**
   * The page agent this call is bound to. Echoed on every tool dispatch so the
   * web tier authorizes the tool as that agent rather than as the person who
   * started the call, and applies the agent's own tool allowlist.
   */
  readonly assistant?: VoiceAssistant;
  readonly hangUp?: typeof hangUpCall;
  /** Injected so tests need no real timers. */
  readonly setTimeoutFn?: typeof setTimeout;
  readonly clearTimeoutFn?: typeof clearTimeout;
  readonly nowFn?: () => number;
};

export type VoiceCallRuntime = {
  /** Tear down: stop listening, settle the meter, end the call. Idempotent. */
  stop(reason: MeterStopReason): Promise<void>;
};

/**
 * Wire the runtime onto a session that has already reached `session.updated`.
 *
 * The seed goes out FIRST and synchronously, before the first frame can be
 * handled: it is the history the model answers against, and an item that lands
 * after the caller has spoken is history the reply has already missed.
 */
export const startVoiceCallRuntime = (
  options: VoiceCallRuntimeOptions,
): VoiceCallRuntime => {
  const { session, bridge, meter, secret, seed, authentication, timezone, locationContext, assistant } =
    options;
  const hangUp = options.hangUp ?? hangUpCall;
  const setTimeoutFn = options.setTimeoutFn ?? setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout;
  const nowFn = options.nowFn ?? Date.now;
  const startedAt = nowFn();
  const { callId, userId, conversationId } = session;

  let stopping: Promise<void> | undefined;
  let unfinished: UnfinishedTranscripts = new Map();
  const order = createTurnOrder((error) => {
    loggers.realtime.error(
      'Realtime voice transcript persistence threw',
      error instanceof Error ? error : new Error(String(error)),
      { callId, conversationId },
    );
  });

  for (const item of seed) {
    session.send(item as unknown as Record<string, unknown>);
  }
  if (seed.length > 0) {
    loggers.realtime.debug('Realtime voice session seeded from its conversation', {
      callId,
      conversationId,
      items: seed.length,
    });
  }

  /**
   * Answer one tool call.
   *
   * `function_call_output` MUST carry a string, and a `response.create` MUST
   * follow it or the model sits on the result without speaking. Both hold on
   * every path below, including failure: a bridge that is down produces a
   * sentence about that rather than silence, because the one unrecoverable
   * outcome is a tool call the model never gets an answer to.
   */
  /**
   * Record the tool call in the thread, so a spoken turn shows its work.
   *
   * NEVER ON THE MODEL'S PATH. The row is written alongside the dispatch, not
   * before it: the caller is sitting through the tool's latency already, and a
   * database write added to it would be latency spent on something nobody is
   * waiting for. A failure here costs the row and nothing else — hence the same
   * `void`-and-catch shape `persistTranscript` uses below.
   *
   * The started write's promise is returned rather than awaited so the finish
   * can chain on it. That ordering is the one thing that matters: both writes
   * name the same row, and a finish that landed first would create the row as a
   * result and then be overwritten back into a spinner.
   */
  const reportToolStarted = (call: FunctionCall): Promise<string | undefined> => {
    if (!conversationId) return Promise.resolve(undefined);
    return bridge
      .send({
        kind: 'tool_started',
        callId,
        userId,
        authentication,
        conversationId,
        toolCallId: call.callId,
        name: call.name,
        argumentsJson: call.argumentsJson,
        ...(assistant === undefined ? {} : { assistant }),
      })
      .then((response) => {
        if (response.ok && response.kind === 'tool_activity') {
          return response.messageId ?? undefined;
        }
        loggers.realtime.warn('Realtime voice tool call was not recorded in the thread', {
          callId,
          tool: call.name,
          error: response.ok ? undefined : response.error,
        });
        return undefined;
      });
  };

  const reportToolFinished = async (
    call: FunctionCall,
    messageId: string,
    output: string,
    errorText?: string,
  ): Promise<void> => {
    if (!conversationId) return;
    const response = await bridge.send({
      kind: 'tool_finished',
      callId,
      userId,
      authentication,
      conversationId,
      messageId,
      toolCallId: call.callId,
      name: call.name,
      argumentsJson: call.argumentsJson,
      output,
      ...(errorText === undefined ? {} : { errorText }),
      ...(assistant === undefined ? {} : { assistant }),
    });
    if (!response.ok) {
      loggers.realtime.warn('Realtime voice tool result was not recorded in the thread', {
        callId,
        tool: call.name,
        error: response.error,
      });
    }
  };

  const answerToolCall = async (call: FunctionCall): Promise<void> => {
    // Started FIRST and unawaited, so the row appears while the tool runs
    // rather than after it — the spinner is the point. It takes its turn like
    // anything said: the request that led to it is saved above it.
    const fill = order.take();
    const started = new Promise<string | undefined>((resolve, reject) => {
      fill(() => {
        const report = reportToolStarted(call);
        report.then(resolve, reject);
        // The row's own failure is handled below, where its result is recorded.
        return report.catch(() => undefined);
      });
    });

    const response = await bridge.send({
      kind: 'tool',
      callId,
      userId,
      authentication,
      ...(conversationId === undefined ? {} : { conversationId }),
      name: call.name,
      argumentsJson: call.argumentsJson,
      ...(timezone === undefined ? {} : { timezone }),
      ...(locationContext === undefined ? {} : { locationContext }),
      ...(assistant === undefined ? {} : { assistant }),
      // A tool that gates its own model call spends where this call spends (SPEND-1).
      ...(meter.spend.kind === 'drive'
        ? {
            spend: {
              driveId: meter.spend.driveId,
              chosen: meter.spend.chosen,
              ...(meter.spend.fallbackFromWalletId ? { fallbackFromWalletId: meter.spend.fallbackFromWalletId } : {}),
            },
          }
        : {}),
    });

    const dispatched = response.ok && response.kind === 'tool';
    const output = dispatched
      ? response.output
      : "I couldn't run that just now. Ask me again in a moment.";

    // TWO DIFFERENT FAILURES, and the thread has to tell them apart from a
    // result. The hop can fail (no response at all), or the hop can succeed
    // carrying a tool that refused, threw or was called with bad parameters —
    // which still returns a speakable sentence, because the model is blocked
    // until it gets one. Neither is a completed tool call.
    const failed = !dispatched || (response.ok && response.kind === 'tool' && response.failed);

    if (!response.ok) {
      loggers.realtime.warn('Realtime voice tool call could not be dispatched', {
        callId,
        userId,
        tool: call.name,
        error: response.error,
      });
    }

    // The model's answer goes out now, before the thread record settles. The
    // record is chained onto the started write purely for ordering.
    session.send(buildFunctionOutput(call.callId, output));

    void started
      .then((messageId) =>
        messageId === undefined
          ? undefined
          : reportToolFinished(call, messageId, output, failed ? output : undefined),
      )
      .catch((error: unknown) => {
        loggers.realtime.error(
          'Realtime voice tool activity record threw',
          error instanceof Error ? error : new Error(String(error)),
          { callId, tool: call.name },
        );
      });
  };

  const handleToolCalls = async (calls: readonly FunctionCall[]): Promise<void> => {
    // Concurrent, then ONE `response.create`. A response per output would have
    // the model start speaking about the first tool while the second is still
    // running, and interrupt itself when the second landed.
    //
    // `allSettled`, not `all`: `answerToolCall` ends in `session.send`, which
    // throws if the socket rejects the frame, and `all` rejects on the FIRST
    // such throw. That would skip the `response.create` below and leave the
    // model holding a turn it never speaks — the one unrecoverable outcome this
    // file's header names. One failed answer must not silence the others.
    const settled = await Promise.allSettled(calls.map((call) => answerToolCall(call)));
    for (const result of settled) {
      if (result.status === 'rejected') {
        loggers.realtime.error(
          'Realtime voice tool answer threw',
          result.reason instanceof Error ? result.reason : new Error(String(result.reason)),
          { callId, userId },
        );
      }
    }
    if (session.ended) return;
    session.send(RESPONSE_CREATE);
  };

  const persistTranscript = async (role: Role, text: string, cutOff: boolean): Promise<void> => {
    if (!conversationId) {
      // An unbound call is a real, supported state — it still runs tools and
      // still meters. There is simply no thread to write into.
      return;
    }
    const response = await bridge.send({
      kind: 'transcript',
      callId,
      userId,
      authentication,
      conversationId,
      role,
      text,
      ...(cutOff ? { cutOff } : {}),
    });
    if (!response.ok) {
      loggers.realtime.warn('Realtime voice transcript was not persisted', {
        callId,
        conversationId,
        role,
        error: response.error,
      });
    }
  };

  /** Says in the chat, once per call, that something the person said could not be written down. */
  let unheardTold = false;
  const unheard = (): (() => Promise<void>) | null => {
    if (!conversationId || unheardTold) return null;
    unheardTold = true;
    const refused = transcription !== 'on';
    return async () => {
      const response = await bridge.send({ kind: 'transcript_missing', callId, userId, authentication, conversationId, refused });
      if (!response.ok) {
        loggers.realtime.warn('Realtime voice missing transcript was not noted in the thread', { callId, conversationId, error: response.error });
      }
    };
  };

  /** Whether the provider writes down what the person says: asked for at the start of a call that has a chat. */
  let transcription: 'asked' | 'on' | 'refused' = 'refused';
  const turns = new Map<string, Turn>();
  /** What the person has started to say and the provider has not yet taken as a turn, by its item. */
  let speaking: { readonly itemId: string | undefined } | null = null;

  const turnOf = (role: Role, itemId: string | undefined): Turn => {
    const key = `${role}:${itemId ?? ''}`;
    const known = turns.get(key);
    // Without an id, a finished turn and the next one share a key, so the finished one makes way.
    if (known && !(known.done && itemId === undefined)) return known;
    const turn: Turn = { role, itemId, fill: order.take(), done: false };
    turns.set(key, turn);
    // From its first sign, whichever event that is, so that no lost event can hold back what follows it.
    if (role === 'user' && transcription !== 'refused') {
      turn.timer = setTimeoutFn(() => {
        loggers.realtime.warn('Realtime voice transcript never arrived', { callId, itemId });
        abandonTurn(turn);
      }, TRANSCRIPT_WAIT_MS);
    }
    return turn;
  };

  /** Settles a turn once; whatever arrives for it later changes nothing. */
  const finishTurn = (turn: Turn, save: () => (() => Promise<void>) | null): void => {
    if (turn.done) return;
    turn.done = true;
    if (turn.timer !== undefined) clearTimeoutFn(turn.timer);
    turn.fill(save());
    if (!openPersonTurns()) wordsArrived();
  };

  const openPersonTurns = (): boolean => [...turns.values()].some((turn) => turn.role === 'user' && !turn.done);
  let wordsArrived: () => void = () => {};

  /** A turn that gets no finished transcript: what was heard of it, else a note for the person's own turn. */
  const abandonTurn = (turn: Turn): void => {
    const heard = unfinished.get(`${turn.role}:${turn.itemId ?? ''}`)?.text;
    finishTurn(turn, () => (heard ? () => persistTranscript(turn.role, heard, true) : turn.role === 'user' ? unheard() : null));
  };

  const abandonTurnsOf = (role: Role): void => {
    for (const turn of [...turns.values()]) if (turn.role === role && !turn.done) abandonTurn(turn);
  };

  /** Keeps the turns of the call in order and saves each one as its words arrive. */
  const followTurns = (event: unknown, type: string | undefined): void => {
    if (!conversationId) return;
    const itemId = itemIdOf(event);

    if (transcription === 'asked') {
      if (type === 'session.updated') transcription = 'on';
      const code = extractErrorCodeFor(event, TRANSCRIPTION_EVENT_ID);
      if (code !== undefined) {
        transcription = 'refused';
        // The code only: the message can quote what was sent.
        loggers.realtime.warn('Realtime voice transcription was refused; the call goes on without it', { callId, code });
        abandonTurnsOf('user');
      }
    }

    if (type === 'input_audio_buffer.speech_started') speaking = { itemId };
    if (type === 'input_audio_buffer.committed') {
      const turn = turnOf('user', itemId);
      speaking = null;
      if (transcription === 'refused') abandonTurn(turn);
      return;
    }

    const spoken = transcriptRoleOf(event);
    if (spoken === undefined) {
      unfinished = trackUnfinishedTranscripts(unfinished, event);
      // A reply that ended without its finished transcript must not hold back what is said next.
      if (type === 'response.done') abandonTurnsOf('assistant');
      return;
    }
    // Its words are here, so it was taken, whether or not that event arrived.
    if (spoken.role === 'user' && speaking?.itemId === itemId) speaking = null;
    const turn = turnOf(spoken.role, itemId);
    if (spoken.phase === 'failed') abandonTurn(turn);
    else if (spoken.phase === 'finished') {
      const text = extractTranscript(event)?.text;
      // Nothing was said: breath, or room noise.
      finishTurn(turn, () => (text ? () => persistTranscript(spoken.role, text, false) : null));
    }
    unfinished = trackUnfinishedTranscripts(unfinished, event);
  };

  const recordTranscription = (event: unknown): void => {
    const usage = extractTranscriptionUsage(event);
    if (!usage) return;
    if (usage.itemId === undefined || usage.seconds === undefined) {
      loggers.realtime.warn('Realtime voice transcription reported no billable duration; it is not charged', { callId, itemId: usage.itemId });
      return;
    }
    meter.recordTranscription(usage.itemId, usage.seconds);
  };

  if (conversationId) {
    try {
      session.send(buildTranscriptionUpdate(TRANSCRIPTION_EVENT_ID, CALL_TRANSCRIPTION_MODEL));
      transcription = 'asked';
    } catch {
      loggers.realtime.warn('Realtime voice transcription could not be asked for; the call goes on without it', { callId });
    }
  }

  const unsubscribe = session.subscribe((event) => {
    const type = eventType(event);

    if (type && ACTIVITY_EVENTS.has(type)) {
      meter.touch();
    }

    // Usage first: a `response.done` that also carries tool calls is still the
    // response whose cost has to be recorded, and dispatch is async.
    const usage = extractUsage(event);
    if (usage) meter.record(usage);
    recordTranscription(event);

    for (const snapshot of extractRateLimits(event)) {
      // The account ceiling is 40,000 tokens/minute across every session on the
      // key, which is what the deployment-wide concurrency cap is sized
      // against. Logged so that sizing can be checked against reality rather
      // than rediscovered as throttling.
      if (snapshot.remaining <= snapshot.limit * 0.1) {
        loggers.realtime.warn('Realtime account rate limit is nearly exhausted', {
          callId,
          name: snapshot.name,
          limit: snapshot.limit,
          remaining: snapshot.remaining,
        });
      }
    }

    // Before the tools: the words that led to a tool call are saved above it.
    followTurns(event, type);

    // An ending call only waits for words and usage; it starts no more work.
    const calls = stopping ? [] : extractFunctionCalls(event);
    if (calls.length > 0) {
      void handleToolCalls(calls).catch((error: unknown) => {
        loggers.realtime.error(
          'Realtime voice tool dispatch failed',
          error instanceof Error ? error : new Error(String(error)),
          { callId, userId },
        );
      });
    }
  });

  /** The last thing said may still be on its way. Nothing more arrives once the socket is closed. */
  const waitForLastWords = async (): Promise<void> => {
    if (session.ended || transcription !== 'on' || !openPersonTurns()) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeoutFn(resolve, LAST_WORDS_WAIT_MS);
      wordsArrived = () => {
        clearTimeoutFn(timer);
        resolve();
      };
    });
  };

  const stop = (reason: MeterStopReason): Promise<void> => {
    if (stopping) return stopping;
    stopping = (async () => {
      await waitForLastWords();
      unsubscribe();
      // The turns the call ended in the middle of, as far as they got.
      for (const turn of [...turns.values()]) if (!turn.done) abandonTurn(turn);
      // Cut off in the middle of speaking, by a limit or by the next call taking over just before one. Someone who hangs
      // up ended it themselves.
      if (speaking && (reason !== 'call_ended' || nowFn() - startedAt >= HANDOVER_FROM_MS)) order.take()(unheard());
      // Metering settles BEFORE the call is torn down: the final window is
      // usually the most expensive part of the call, and a teardown that raced
      // it would drop it.
      //
      // But it must not BLOCK the teardown. A rejecting settle used to skip
      // both the hangup and `session.end` below, leaving exactly the state this
      // whole path exists to prevent — a live browser call with nobody metering
      // it — and the rejection then escaped into the `void runtime?.stop(…)`
      // calls in `attach-handler.ts`, where an unhandled rejection takes the
      // process down and every other live call with it. An unbilled final
      // window is a bad outcome; an unbilled ONGOING call is a worse one.
      try {
        await meter.stop(reason);
      } catch (error) {
        loggers.realtime.error(
          'Realtime voice meter settle threw during teardown; tearing the call down anyway',
          error instanceof Error ? error : new Error(String(error)),
          { callId, userId, reason },
        );
      }
      // Ends the BROWSER's call, not just our view of it — on EVERY reason,
      // including 'call_ended'.
      //
      // 'call_ended' means our attached socket closed, and that is not proof
      // the call did. The same reason covers a network drop, a process
      // shutdown and the one-hour socket backstop, none of which touch the
      // browser's independent WebRTC session: skipping the hangup for those
      // left the user talking to a model whose metering and transcript
      // supervision had already stopped. Asking twice is free — a call that
      // really did end answers 404, which `hangUpCall` reads as "already
      // ended" — while asking zero times bills nobody for a live call.
      await hangUp(callId, secret);
      session.end(reason);
      await order.saved();
    })();
    return stopping;
  };

  return { stop };
};
