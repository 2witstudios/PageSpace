/**
 * Replay cases: real failing turns, sampled evenly across failure types.
 *
 * A case names a conversation and a user turn; the conversation itself stays
 * where it is (the audit dump), so the case list carries no user text and can
 * be shared freely. Sampling is deterministic (hash of seed + case id), so the
 * same seed always picks the same cases and an A/B is reproducible.
 */
import type { Transcript } from '../agent-quality-metrics/metrics';
import { FAILURE_TYPES, findFailingTurns, type FailureType, type TurnMetrics } from './turns';
import { hashString } from './stats';

export interface ReplayCase {
  id: string;
  conversationId: string;
  turn: number;
  failureTypes: FailureType[];
  agentId: string | null;
  agentTitle: string;
  model: string;
  /** What the original response to this turn measured. */
  original: TurnMetrics;
}

export interface CaseSelection {
  /** Cases wanted per failure type (a case counts toward every type it shows). */
  perType: number;
  seed: number;
  /** Spread the sample: at most this many cases from one conversation. */
  maxPerConversation?: number;
}

export function candidateCases(transcripts: readonly Transcript[]): ReplayCase[] {
  return transcripts.flatMap((t) =>
    findFailingTurns(t).map((f) => ({
      id: `${t.id}#${f.turn}`,
      conversationId: t.id,
      turn: f.turn,
      failureTypes: f.failureTypes,
      agentId: t.agentId,
      agentTitle: t.agentTitle,
      model: t.model,
      original: f.metrics,
    })),
  );
}

export function selectCases(candidates: readonly ReplayCase[], selection: CaseSelection): ReplayCase[] {
  const maxPerConversation = selection.maxPerConversation ?? 1;
  const ordered = [...candidates].sort(
    (a, b) => hashString(`${selection.seed}:${a.id}`) - hashString(`${selection.seed}:${b.id}`) || a.id.localeCompare(b.id),
  );
  const chosen = new Map<string, ReplayCase>();
  const perConversation = new Map<string, number>();
  const perType = new Map<FailureType, number>(FAILURE_TYPES.map((t) => [t, 0]));

  for (const type of FAILURE_TYPES) {
    for (const c of ordered) {
      if ((perType.get(type) ?? 0) >= selection.perType) break;
      if (!c.failureTypes.includes(type)) continue;
      if (chosen.has(c.id)) continue;
      if ((perConversation.get(c.conversationId) ?? 0) >= maxPerConversation) continue;
      chosen.set(c.id, c);
      perConversation.set(c.conversationId, (perConversation.get(c.conversationId) ?? 0) + 1);
      for (const t of c.failureTypes) perType.set(t, (perType.get(t) ?? 0) + 1);
    }
  }
  return [...chosen.values()].sort((a, b) => a.id.localeCompare(b.id));
}
