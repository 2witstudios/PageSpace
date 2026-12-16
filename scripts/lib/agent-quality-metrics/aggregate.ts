/**
 * Group per-conversation metrics into rates (overall, per model, per agent,
 * per source) and compare two reports. Pure: no I/O.
 */
import { computeConversationMetrics, type ConversationMetrics, type Transcript } from './metrics';

export interface GroupTotals {
  toolCalls: number;
  toolErrors: number;
  executeToolCalls: number;
  executeWithoutSelect: number;
  emptyArgCalls: number;
  identicalRetryStreaks: number;
  conversationsWithStreak: number;
  capabilityDenialsWithToolPresent: number;
  claimsWithoutWrite: number;
  lineEdits: number;
  writesBeforeRead: number;
  duplicateCreatePage: number;
  conversationsWithCorrection: number;
  conversationsWithFollowUp: number;
  loadSkillCalls: number;
  conversationsWithLoadSkill: number;
  capabilityGapBuilt: number;
  capabilityGapGaveUp: number;
}

/** Every rate is null when its denominator is zero: "no data" is not "0%". */
export interface GroupRates {
  toolErrorRate: number | null;
  executeWithoutSelectRate: number | null;
  emptyArgRate: number | null;
  identicalRetryConversationRate: number | null;
  capabilityDenialsPerConversation: number | null;
  claimWithoutWritePerConversation: number | null;
  writeBeforeReadRate: number | null;
  duplicateCreatePagePerConversation: number | null;
  userCorrectionRate: number | null;
  loadSkillRate: number | null;
  capabilityGapBuiltShare: number | null;
}

export interface GroupMetrics {
  key: string;
  conversations: number;
  totals: GroupTotals;
  rates: GroupRates;
}

export interface Report {
  generatedAt: string;
  options: Record<string, unknown>;
  overall: GroupMetrics;
  byModel: GroupMetrics[];
  byAgent: GroupMetrics[];
  bySource: GroupMetrics[];
  conversations: ConversationMetrics[];
}

const ratio = (n: number, d: number): number | null => (d === 0 ? null : n / d);

export function aggregate(rows: ConversationMetrics[], key = 'overall'): GroupMetrics {
  const sum = (pick: (r: ConversationMetrics) => number) => rows.reduce((acc, r) => acc + pick(r), 0);
  const count = (pred: (r: ConversationMetrics) => boolean) => rows.filter(pred).length;
  const totals: GroupTotals = {
    toolCalls: sum((r) => r.toolCalls),
    toolErrors: sum((r) => r.toolErrors),
    executeToolCalls: sum((r) => r.executeToolCalls),
    executeWithoutSelect: sum((r) => r.executeWithoutSelect),
    emptyArgCalls: sum((r) => r.emptyArgCalls),
    identicalRetryStreaks: sum((r) => r.identicalRetryStreaks),
    conversationsWithStreak: count((r) => r.identicalRetryStreaks > 0),
    capabilityDenialsWithToolPresent: sum((r) => r.capabilityDenialsWithToolPresent),
    claimsWithoutWrite: sum((r) => r.claimsWithoutWrite),
    lineEdits: sum((r) => r.lineEdits),
    writesBeforeRead: sum((r) => r.writesBeforeRead),
    duplicateCreatePage: sum((r) => r.duplicateCreatePage),
    conversationsWithCorrection: count((r) => r.userCorrections > 0),
    conversationsWithFollowUp: count((r) => r.userMessages > 1),
    loadSkillCalls: sum((r) => r.loadSkillCalls),
    conversationsWithLoadSkill: count((r) => r.loadSkillCalls > 0),
    capabilityGapBuilt: count((r) => r.capabilityGap === 'built'),
    capabilityGapGaveUp: count((r) => r.capabilityGap === 'gaveUp'),
  };
  const n = rows.length;
  return {
    key,
    conversations: n,
    totals,
    rates: {
      toolErrorRate: ratio(totals.toolErrors, totals.toolCalls),
      executeWithoutSelectRate: ratio(totals.executeWithoutSelect, totals.executeToolCalls),
      emptyArgRate: ratio(totals.emptyArgCalls, totals.toolCalls),
      identicalRetryConversationRate: ratio(totals.conversationsWithStreak, n),
      capabilityDenialsPerConversation: ratio(totals.capabilityDenialsWithToolPresent, n),
      claimWithoutWritePerConversation: ratio(totals.claimsWithoutWrite, n),
      writeBeforeReadRate: ratio(totals.writesBeforeRead, totals.lineEdits),
      duplicateCreatePagePerConversation: ratio(totals.duplicateCreatePage, n),
      userCorrectionRate: ratio(totals.conversationsWithCorrection, n),
      loadSkillRate: ratio(totals.conversationsWithLoadSkill, n),
      capabilityGapBuiltShare: ratio(totals.capabilityGapBuilt, totals.capabilityGapBuilt + totals.capabilityGapGaveUp),
    },
  };
}

function groupBy(rows: ConversationMetrics[], keyOf: (r: ConversationMetrics) => string): GroupMetrics[] {
  const groups = new Map<string, ConversationMetrics[]>();
  for (const row of rows) {
    const key = keyOf(row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.entries()]
    .map(([key, group]) => aggregate(group, key))
    .sort((a, b) => b.conversations - a.conversations || a.key.localeCompare(b.key));
}

export function buildReport(transcripts: Transcript[], options: { generatedAt: string } & Record<string, unknown>): Report {
  const rows = transcripts.map(computeConversationMetrics);
  const { generatedAt, ...rest } = options;
  return {
    generatedAt,
    options: rest,
    overall: aggregate(rows),
    byModel: groupBy(rows, (r) => r.model),
    byAgent: groupBy(rows, (r) => r.agentKey),
    bySource: groupBy(rows, (r) => r.source),
    conversations: rows,
  };
}

export interface MetricDelta {
  metric: keyof GroupRates;
  baseline: number | null;
  current: number | null;
  delta: number | null;
}

/** Overall rates, current minus baseline. Lower is better for every rate except loadSkillRate and capabilityGapBuiltShare. */
export function compareReports(baseline: Report, current: Report): MetricDelta[] {
  return (Object.keys(current.overall.rates) as Array<keyof GroupRates>).map((metric) => {
    const b = baseline.overall.rates[metric];
    const c = current.overall.rates[metric];
    return { metric, baseline: b, current: c, delta: b === null || c === null ? null : c - b };
  });
}
