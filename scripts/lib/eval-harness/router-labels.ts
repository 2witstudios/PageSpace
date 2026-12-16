/**
 * Build the router label set from real user turns.
 *
 * 1. extract — every user message in the audit, with the 2 prior turns as
 *    context (what the router's stage A query will see), deduplicated so a
 *    scheduled prompt sent 40 times is one item.
 * 2. label — two independent labelers (different model families, neither
 *    sees the other) each return a set of skills or `none`.
 * 3. adjudicate — where the two sets differ, a third model sees both and the
 *    turn and decides. Agreement is kept per item so a reader can audit the
 *    disagreements, and inter-labeler agreement is reported.
 */
import type { Transcript } from '../agent-quality-metrics/metrics';
import { hashString } from './stats';
import { LABEL_IDS, NONE, labelingGuide } from './router-taxonomy';

export interface RouterTurn {
  /** Stable: hash of the conversation id and message id. */
  id: string;
  conversationId: string;
  messageId: string;
  agentTitle: string;
  /** Up to two prior turns, oldest first, each truncated. */
  context: Array<{ role: 'user' | 'assistant'; text: string }>;
  text: string;
}

const CONTEXT_CHARS = 600;
const TURN_CHARS = 4000;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… [truncated]` : s);
const textOf = (parts: ReadonlyArray<{ type: string; text?: string }>) =>
  parts.filter((p) => p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n').trim();
const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

export function extractRouterTurns(transcripts: readonly Transcript[]): RouterTurn[] {
  const seen = new Set<string>();
  const turns: RouterTurn[] = [];
  for (const t of transcripts) {
    t.messages.forEach((m, i) => {
      if (m.role !== 'user') return;
      const text = textOf(m.parts);
      if (!text) return;
      const key = normalize(text).slice(0, 2000);
      if (seen.has(key)) return;
      seen.add(key);
      const context = t.messages
        .slice(0, i)
        .filter((p) => p.role === 'user' || p.role === 'assistant')
        .map((p) => ({ role: p.role as 'user' | 'assistant', text: clip(textOf(p.parts), CONTEXT_CHARS) }))
        .filter((p) => p.text)
        .slice(-4);
      turns.push({
        id: hashString(`${t.id}:${m.id}`).toString(36),
        conversationId: t.id,
        messageId: m.id,
        agentTitle: t.agentTitle,
        context,
        text: clip(text, TURN_CHARS),
      });
    });
  }
  return turns;
}

export function buildLabelPrompt(turn: RouterTurn): string {
  const context = turn.context.length
    ? turn.context.map((c) => `[${c.role.toUpperCase()}] ${c.text}`).join('\n')
    : '(this is the first message of the conversation)';
  return `You label turns for a skill router in PageSpace, an AI workspace (pages, drives, AI agents with tools, cloud sandboxes, the user's own computer, integrations, schedules).

For the LAST user message below, decide which skill playbooks the assistant should follow to handle it well. ~90% of turns need none.

${labelingGuide()}

The assistant is "${turn.agentTitle}".

EARLIER IN THE CONVERSATION:
${context}

THE TURN TO LABEL (last user message):
${turn.text}

Answer with JSON only: {"skills": ["skill-id", ...]} using ids from the list, or {"skills": ["none"]}.`;
}

export function buildAdjudicationPrompt(turn: RouterTurn, a: readonly string[], b: readonly string[]): string {
  return `${buildLabelPrompt(turn)}

Two labelers disagreed on this turn.
Labeler A: ${JSON.stringify(a)}
Labeler B: ${JSON.stringify(b)}

Decide the correct label set yourself (you may pick either, combine, or choose differently). Answer with JSON only: {"skills": [...]}.`;
}

/** Read a labeler's answer into a valid label set; unknown ids are dropped, empty means none. */
export function parseLabels(raw: string): { labels: string[]; valid: boolean } {
  const match = /\{[\s\S]*\}/.exec(raw);
  if (!match) return { labels: [NONE], valid: false };
  try {
    const parsed = JSON.parse(match[0]) as { skills?: unknown };
    if (!Array.isArray(parsed.skills)) return { labels: [NONE], valid: false };
    const ids = [...new Set(parsed.skills.filter((s): s is string => typeof s === 'string' && LABEL_IDS.includes(s)))];
    const skills = ids.filter((s) => s !== NONE).sort();
    return { labels: skills.length > 0 ? skills : [NONE], valid: ids.length === parsed.skills.length };
  } catch {
    return { labels: [NONE], valid: false };
  }
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

export interface LabeledTurn {
  id: string;
  conversationId: string;
  messageId: string;
  labelerA: string[];
  labelerB: string[];
  /** The gold label: the agreed set, or the adjudicator's. ['none'] for no skill. */
  gold: string[];
  agreement: 'agreed' | 'adjudicated';
}

export function resolveGold(turn: Pick<RouterTurn, 'id' | 'conversationId' | 'messageId'>, a: string[], b: string[], adjudicated?: string[]): LabeledTurn {
  const agreed = sameSet(a, b);
  if (!agreed && !adjudicated) throw new Error(`Turn ${turn.id}: labelers disagree and no adjudication was given`);
  return {
    id: turn.id,
    conversationId: turn.conversationId,
    messageId: turn.messageId,
    labelerA: a,
    labelerB: b,
    gold: agreed ? a : (adjudicated as string[]),
    agreement: agreed ? 'agreed' : 'adjudicated',
  };
}

/**
 * The turns the two labelers disagreed on, for the owner to review: each with
 * its prior context, both labels and the adjudicated gold. Contains real user
 * text, so write it next to the labels (outside the repo), never commit it.
 */
export function renderDisagreements(
  labels: readonly LabeledTurn[],
  turns: readonly RouterTurn[],
  models: { labelerA: string; labelerB: string; adjudicator: string },
): string {
  const byId = new Map(turns.map((t) => [t.id, t]));
  const disputed = labels.filter((l) => l.agreement === 'adjudicated');
  const lines = [
    '# Router label disagreements',
    '',
    `${disputed.length} of ${labels.length} turns: the labelers' skill sets differed and the adjudicator chose the gold. Correct a gold label by editing \`gold\` for that id in labels.jsonl.`,
    '',
  ];
  for (const l of disputed) {
    const t = byId.get(l.id);
    lines.push(`## ${l.id}${t ? ` · ${t.agentTitle}` : ''}`, '');
    for (const c of t?.context ?? []) lines.push(`> **${c.role}:** ${c.text.replace(/\n+/g, ' ')}`, '>');
    lines.push(`> **user (labeled):** ${(t?.text ?? '(turn text missing)').replace(/\n+/g, ' ')}`, '');
    lines.push(`- A (${models.labelerA}): ${l.labelerA.join(', ')}`);
    lines.push(`- B (${models.labelerB}): ${l.labelerB.join(', ')}`);
    lines.push(`- Gold (${models.adjudicator}): ${l.gold.join(', ')}`, '');
  }
  return `${lines.join('\n')}\n`;
}

/** Share of conversations in the dev split (tau and other fitting); the rest is test. */
export const DEV_SHARE = 0.4;

/** Dev or test, by conversation, so no conversation's turns straddle the two. */
export function splitOf(conversationId: string): 'dev' | 'test' {
  // FNV-1a then a murmur3 finalizer: FNV alone leaves the high bits poorly mixed for similar ids.
  let h = hashString(`router-split:${conversationId}`);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 2 ** 32 < DEV_SHARE ? 'dev' : 'test';
}

/** The published row a router is measured against. */
export interface RouterEvalRow {
  id: string;
  conversationId: string;
  split: 'dev' | 'test';
  /** The user message being routed. */
  query: string;
  /** The prior messages the labelers saw (up to 4, oldest first, each clipped). */
  history: Array<{ role: 'user' | 'assistant'; text: string }>;
  /** Gold skill ids; [] means no skill should be injected. */
  skills: string[];
  /** 'user' when any gold skill is a user skill. */
  scope: 'builtin' | 'user';
  agreement: 'agreed' | 'adjudicated';
}

export function exportRouterEval(
  turns: readonly RouterTurn[],
  labels: readonly LabeledTurn[],
  options: { kindOf: (skill: string) => 'builtin' | 'user' },
): RouterEvalRow[] {
  const byId = new Map(turns.map((t) => [t.id, t]));
  return labels.flatMap((l) => {
    const t = byId.get(l.id);
    if (!t) return [];
    const skills = l.gold.filter((g) => g !== NONE);
    return [{
      id: l.id,
      conversationId: l.conversationId,
      split: splitOf(l.conversationId),
      query: t.text,
      history: t.context,
      skills,
      scope: skills.some((s) => options.kindOf(s) === 'user') ? 'user' : 'builtin',
      agreement: l.agreement,
    }];
  });
}

/** A row's gold in the scorer's terms (no skill = ['none']). */
export const goldOf = (row: Pick<RouterEvalRow, 'skills'>): string[] => (row.skills.length > 0 ? row.skills : [NONE]);
