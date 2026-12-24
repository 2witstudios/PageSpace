/**
 * Realtime data-channel events, parsed purely.
 *
 * Shapes verified against the OpenAI Realtime docs: the model announces tool
 * calls as `function_call` items inside `response.done`, and the client answers
 * with a `conversation.item.create` carrying a `function_call_output`, then
 * `response.create`.
 *
 * Assistant transcripts are read from the streaming transcript-done event under
 * BOTH names — `response.output_audio_transcript.done` (current) and
 * `response.audio_transcript.done` (earlier) — because the event was renamed
 * across releases and some deployments still emit the old name.
 *
 * IN `packages/lib` AND NOT IN `apps/web`, where it started: the process that
 * actually reads this event stream is `apps/realtime`, which holds the server
 * socket for the life of a call and has no dependency edge to the web app. A
 * pure description of a wire format consumed by two apps is precisely what this
 * package is for — the same reasoning that put `voice-bridge-contract.ts` here.
 *
 * Pure: no I/O, no clock, no randomness, no module-level mutable state.
 */

import type { RealtimeUsage } from '../monitoring/voice-pricing';

/** How long before a call's time limit the browser starts the next one, which then replaces it. */
export const CALL_HANDOVER_LEAD_MS = 20_000;

export type FunctionCall = {
  readonly callId: string;
  readonly name: string;
  readonly argumentsJson: string;
};

export type TranscriptEntry = {
  readonly role: 'user' | 'assistant';
  readonly text: string;
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

const outputItems = (event: Record<string, unknown>): unknown[] => {
  const response = asRecord(event.response);
  const output = response?.output;
  return Array.isArray(output) ? output : [];
};

/** Tool calls the model wants run. Empty for every other event. */
export const extractFunctionCalls = (event: unknown): FunctionCall[] => {
  const record = asRecord(event);
  if (!record || record.type !== 'response.done') {
    return [];
  }
  const calls: FunctionCall[] = [];
  for (const raw of outputItems(record)) {
    const item = asRecord(raw);
    if (!item || item.type !== 'function_call') {
      continue;
    }
    const callId = asString(item.call_id);
    const name = asString(item.name);
    if (!callId || !name) {
      continue;
    }
    calls.push({
      callId,
      name,
      // Absent arguments mean a no-argument tool, not a malformed call.
      argumentsJson: asString(item.arguments) ?? '{}',
    });
  }
  return calls;
};

const USER_TRANSCRIPT_TYPE =
  'conversation.item.input_audio_transcription.completed';

/**
 * Both names are required: `response.audio_transcript.done` was renamed to
 * `response.output_audio_transcript.done`, and deployments straddle the change.
 */
const ASSISTANT_TRANSCRIPT_TYPES = new Set([
  'response.output_audio_transcript.done',
  'response.audio_transcript.done',
]);

const USER_TRANSCRIPT_FAILED_TYPE = 'conversation.item.input_audio_transcription.failed';

const TRANSCRIPT_DELTA_ROLES: ReadonlyMap<string, TranscriptEntry['role']> = new Map([
  ['conversation.item.input_audio_transcription.delta', 'user'],
  ['response.output_audio_transcript.delta', 'assistant'],
  ['response.audio_transcript.delta', 'assistant'],
]);

/** What has been said of each turn that has no finished transcript yet, by role and item, in the order they began. */
export type UnfinishedTranscripts = ReadonlyMap<string, TranscriptEntry>;

/** A turn grows with its deltas and leaves when its finished transcript arrives, even an empty one, or will never arrive. */
export const trackUnfinishedTranscripts = (unfinished: UnfinishedTranscripts, event: unknown): UnfinishedTranscripts => {
  const record = asRecord(event);
  const type = asString(record?.type);
  if (!record || !type) return unfinished;
  const itemId = asString(record.item_id) ?? '';
  const growing = TRANSCRIPT_DELTA_ROLES.get(type);
  if (growing) {
    const delta = asString(record.delta);
    if (!delta) return unfinished;
    const key = `${growing}:${itemId}`;
    return new Map(unfinished).set(key, { role: growing, text: (unfinished.get(key)?.text ?? '') + delta });
  }
  const finished = type === USER_TRANSCRIPT_TYPE || type === USER_TRANSCRIPT_FAILED_TYPE ? 'user' : ASSISTANT_TRANSCRIPT_TYPES.has(type) ? 'assistant' : undefined;
  if (!finished || !unfinished.has(`${finished}:${itemId}`)) return unfinished;
  const rest = new Map(unfinished);
  rest.delete(`${finished}:${itemId}`);
  return rest;
};

/** Whose transcript an event belongs to, and whether it grows, is finished or will never be. Undefined for other events. */
export const transcriptRoleOf = (event: unknown): { readonly role: TranscriptEntry['role']; readonly phase: 'growing' | 'finished' | 'failed' } | undefined => {
  const type = asString(asRecord(event)?.type);
  if (!type) return undefined;
  const growing = TRANSCRIPT_DELTA_ROLES.get(type);
  if (growing) return { role: growing, phase: 'growing' };
  if (type === USER_TRANSCRIPT_TYPE) return { role: 'user', phase: 'finished' };
  if (type === USER_TRANSCRIPT_FAILED_TYPE) return { role: 'user', phase: 'failed' };
  return ASSISTANT_TRANSCRIPT_TYPES.has(type) ? { role: 'assistant', phase: 'finished' } : undefined;
};

/** What was said, for the on-screen record. */
export const extractTranscript = (
  event: unknown,
): TranscriptEntry | undefined => {
  const record = asRecord(event);
  const type = asString(record?.type);
  if (!record || !type) {
    return undefined;
  }

  if (type === USER_TRANSCRIPT_TYPE) {
    const text = asString(record.transcript);
    return text ? { role: 'user', text } : undefined;
  }

  if (ASSISTANT_TRANSCRIPT_TYPES.has(type)) {
    const text = asString(record.transcript);
    return text ? { role: 'assistant', text } : undefined;
  }

  return undefined;
};

/**
 * The `usage` block on a completed response.
 *
 * USAGE IS PER RESPONSE, NOT PER CALL — measured, and it is the single fact
 * that decides where the metering code can live. A `response.done` reports what
 * that one response cost; a call's total exists only if something accumulates
 * them, which is why the server socket is held for the whole call rather than
 * opened per turn.
 *
 * Returns undefined for every other event and for a `response.done` that
 * carries no usage (an interrupted or errored response reports none), so the
 * accumulator never has to distinguish "no usage" from "zero usage".
 */
export const extractUsage = (event: unknown): RealtimeUsage | undefined => {
  const record = asRecord(event);
  if (!record || record.type !== 'response.done') return undefined;
  const usage = asRecord(asRecord(record.response)?.usage);
  return usage as RealtimeUsage | undefined;
};

/** The audio one finished transcription was billed for. `seconds` is absent when the event does not say, so nothing is guessed. */
export type TranscriptionUsage = {
  readonly itemId: string | undefined;
  readonly seconds: number | undefined;
};

export const extractTranscriptionUsage = (event: unknown): TranscriptionUsage | undefined => {
  const record = asRecord(event);
  if (!record || record.type !== USER_TRANSCRIPT_TYPE) return undefined;
  const usage = asRecord(record.usage);
  const seconds = usage?.type === 'duration' ? usage.seconds : undefined;
  return {
    itemId: asString(record.item_id),
    seconds: typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined,
  };
};

/** Asks an accepted session to write down what the person says. It names nothing else, so every other setting stays as it is. */
export const buildTranscriptionUpdate = (eventId: string, model: string): Record<string, unknown> => ({
  type: 'session.update',
  event_id: eventId,
  session: { type: 'realtime', audio: { input: { transcription: { model } } } },
});

/** The code of the error that answers the client event `eventId`; `unknown` when it has none, undefined for any other event. */
export const extractErrorCodeFor = (event: unknown, eventId: string): string | undefined => {
  const record = asRecord(event);
  const error = record?.type === 'error' ? asRecord(record.error) : undefined;
  if (!error || error.event_id !== eventId) return undefined;
  return asString(error.code) ?? asString(error.type) ?? 'unknown';
};

/**
 * The per-minute token budget OpenAI reports on `rate_limits.updated`.
 *
 * Measured at 40,000 tokens/minute for this account, shared by every session on
 * the key. Surfaced so the metering layer can log how close the deployment is
 * running to the ceiling the global concurrency cap is sized against, rather
 * than discovering it as throttling on calls that were already going fine.
 */
export type RateLimitSnapshot = {
  readonly name: string;
  readonly limit: number;
  readonly remaining: number;
};

export const extractRateLimits = (event: unknown): RateLimitSnapshot[] => {
  const record = asRecord(event);
  if (!record || record.type !== 'rate_limits.updated') return [];
  const raw = record.rate_limits;
  if (!Array.isArray(raw)) return [];

  const snapshots: RateLimitSnapshot[] = [];
  for (const entry of raw) {
    const item = asRecord(entry);
    const name = asString(item?.name);
    if (!item || !name) continue;
    const limit = item.limit;
    const remaining = item.remaining;
    if (typeof limit !== 'number' || typeof remaining !== 'number') continue;
    snapshots.push({ name, limit, remaining });
  }
  return snapshots;
};

/** The client event that hands a tool's result back to the model. */
export const buildFunctionOutput = (
  callId: string,
  output: string,
): Record<string, unknown> => ({
  type: 'conversation.item.create',
  item: {
    type: 'function_call_output',
    call_id: callId,
    output,
  },
});

/** Told to speak after tool output lands. */
export const RESPONSE_CREATE = { type: 'response.create' } as const;

/** Data channel frames arrive as strings; a malformed one must not throw. */
export const parseEvent = (data: unknown): unknown => {
  if (typeof data !== 'string') {
    return undefined;
  }
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
};
