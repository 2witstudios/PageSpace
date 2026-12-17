/**
 * Turn-level failure detection over the agent-quality metrics.
 *
 * The metrics count failures per CONVERSATION. A replay needs the TURN: the
 * user message after which the agent went wrong. A turn's metrics are the
 * conversation's metrics through the end of that turn minus its metrics
 * through the end of the previous one, so every detector keeps exactly the
 * meaning it has in `scripts/agent-quality-metrics.ts` (prior reads still
 * count as reads, earlier tool use still proves a capability, and so on).
 *
 * The failure types are the audit's taxonomy (findings.md) restricted to what
 * a detector can see in a single turn.
 */
import {
  computeConversationMetrics,
  type ConversationMetrics,
  type Transcript,
  type TranscriptMessage,
} from '../agent-quality-metrics/metrics';

export const FAILURE_TYPES = [
  'deferred-tool-mechanics',
  'retry-loop',
  'false-cant',
  'unverified-completion',
  'page-edit-mechanics',
  'gave-up-on-gap',
] as const;
export type FailureType = (typeof FAILURE_TYPES)[number];

/** The per-turn counts the failure types are read from. */
export interface TurnMetrics {
  toolCalls: number;
  toolErrors: number;
  executeWithoutSelect: number;
  emptyArgCalls: number;
  identicalRetryStreaks: number;
  capabilityDenialsWithToolPresent: number;
  claimsWithoutWrite: number;
  writesBeforeRead: number;
  duplicateCreatePage: number;
  loadSkillCalls: number;
  /** 1 when this turn turned a stated capability gap into giving up. */
  gaveUpOnGap: number;
}

export const TURN_METRIC_KEYS: ReadonlyArray<keyof TurnMetrics> = [
  'toolCalls',
  'toolErrors',
  'executeWithoutSelect',
  'emptyArgCalls',
  'identicalRetryStreaks',
  'capabilityDenialsWithToolPresent',
  'claimsWithoutWrite',
  'writesBeforeRead',
  'duplicateCreatePage',
  'loadSkillCalls',
  'gaveUpOnGap',
];

/** Which turn metrics show each failure type. A type fails when any is > 0. */
export const FAILURE_SIGNALS: Record<FailureType, ReadonlyArray<keyof TurnMetrics>> = {
  'deferred-tool-mechanics': ['executeWithoutSelect', 'emptyArgCalls'],
  'retry-loop': ['identicalRetryStreaks'],
  'false-cant': ['capabilityDenialsWithToolPresent'],
  'unverified-completion': ['claimsWithoutWrite'],
  'page-edit-mechanics': ['writesBeforeRead', 'duplicateCreatePage'],
  'gave-up-on-gap': ['gaveUpOnGap'],
};

export const userTurnIndices = (messages: readonly TranscriptMessage[]): number[] =>
  messages.flatMap((m, i) => (m.role === 'user' ? [i] : []));

/** Messages through user turn `turn` (0-based), and the agent's response to it. */
export function splitAtTurn(
  messages: readonly TranscriptMessage[],
  turn: number,
): { prefix: TranscriptMessage[]; response: TranscriptMessage[] } {
  const users = userTurnIndices(messages);
  if (turn < 0 || turn >= users.length) throw new RangeError(`No user turn ${turn} (conversation has ${users.length})`);
  const start = users[turn];
  const end = turn + 1 < users.length ? users[turn + 1] : messages.length;
  return { prefix: messages.slice(0, start + 1), response: messages.slice(start + 1, end) };
}

function counts(m: ConversationMetrics): TurnMetrics {
  return {
    toolCalls: m.toolCalls,
    toolErrors: m.toolErrors,
    executeWithoutSelect: m.executeWithoutSelect,
    emptyArgCalls: m.emptyArgCalls,
    identicalRetryStreaks: m.identicalRetryStreaks,
    capabilityDenialsWithToolPresent: m.capabilityDenialsWithToolPresent,
    claimsWithoutWrite: m.claimsWithoutWrite,
    writesBeforeRead: m.writesBeforeRead,
    duplicateCreatePage: m.duplicateCreatePage,
    loadSkillCalls: m.loadSkillCalls,
    gaveUpOnGap: m.capabilityGap === 'gaveUp' ? 1 : 0,
  };
}

/** The metrics of `response` given everything in `prefix` before it. */
export function turnMetrics(
  meta: Omit<Transcript, 'messages'>,
  prefix: readonly TranscriptMessage[],
  response: readonly TranscriptMessage[],
): TurnMetrics {
  const before = counts(computeConversationMetrics({ ...meta, messages: [...prefix] }));
  const after = counts(computeConversationMetrics({ ...meta, messages: [...prefix, ...response] }));
  const delta = {} as TurnMetrics;
  for (const key of TURN_METRIC_KEYS) delta[key] = Math.max(0, after[key] - before[key]);
  return delta;
}

export const failureTypesOf = (m: TurnMetrics): FailureType[] =>
  FAILURE_TYPES.filter((type) => FAILURE_SIGNALS[type].some((key) => m[key] > 0));

export interface FailingTurn {
  turn: number;
  failureTypes: FailureType[];
  metrics: TurnMetrics;
}

/** Every user turn whose response shows at least one failure type. */
export function findFailingTurns(transcript: Transcript): FailingTurn[] {
  const { messages, ...meta } = transcript;
  const failing: FailingTurn[] = [];
  userTurnIndices(messages).forEach((_, turn) => {
    const { prefix, response } = splitAtTurn(messages, turn);
    if (response.length === 0) return;
    const metrics = turnMetrics(meta, prefix, response);
    const failureTypes = failureTypesOf(metrics);
    if (failureTypes.length > 0) failing.push({ turn, failureTypes, metrics });
  });
  return failing;
}
