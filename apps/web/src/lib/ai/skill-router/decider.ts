/**
 * The skill router's decision model: TypeSafe Jev 1.14 on OpenRouter's
 * decisions API, one yes/no question per skill in a single request. Yes/no per
 * skill rather than one forced choice, so "none of them" is a possible answer:
 * it is the right one on most turns.
 *
 * THE THRESHOLD. 0.85 was fitted on 245 labelled turns for 90% precision and
 * scored on 295 held-out ones: 87.4% precision, 28.5% recall. Two things
 * differ here from what was measured, and only live use can say how much they
 * matter: the skills had placeholder descriptions, and an embedding shortlist
 * chose ten of them first (production has no embedding server, so every
 * permitted skill is asked about instead).
 *
 * It holds for one checkpoint only. Any other answering model selects nothing.
 */

import { clipDescription } from '@pagespace/lib/commands/command-core';

export const ROUTER_MODEL = 'typesafe/jev-1.14';
/** The dated checkpoint the threshold was fitted on, as the API names it in its answer. */
export const CALIBRATED_CHECKPOINT = 'typesafe/jev-1.14-20261014';
export const SELECT_THRESHOLD = 0.85;
/** A turn rarely spans more than two playbooks; more bodies is mostly noise. */
export const MAX_SELECTED = 2;
/**
 * An agent with more skills than this is not routed: asking about some of them
 * would silently hide the rest. A question is about 115 tokens for the
 * built-in skills and at most 215 (a clipped description), so 40 is about
 * 4,600 tokens, 8,600 at worst, plus up to 1,000 of conversation. Latency at
 * this size is unmeasured; the bake-off timed ten questions.
 */
export const MAX_QUESTIONS = 40;

const DESCRIPTION_LIMIT = 600;

export interface SkillCandidate {
  readonly commandId: string;
  readonly name: string;
  readonly description: string;
}

export interface Decision {
  /** Whether CALIBRATED_CHECKPOINT answered. When false the scores mean nothing to the threshold. */
  readonly calibrated: boolean;
  /** commandId → P(yes). A skill the model gave no usable answer for is absent. */
  readonly scores: Readonly<Record<string, number>>;
  readonly inputTokens?: number;
  readonly costUsd?: number;
}

/** A failure described by its kind alone, so nothing of the request can reach a log. */
export class DeciderHttpError extends Error {
  constructor(readonly status: number) {
    super(`Skill router request failed: HTTP ${status}`);
    this.name = 'DeciderHttpError';
  }
}

/**
 * Descriptions can be user-authored, so they are flattened to one line and
 * clipped: they may sway the answer, never the structure of the request.
 */
export function buildQuestion({ name, description }: SkillCandidate): { type: 'noul'; instructions: string } {
  return {
    type: 'noul',
    instructions: [
      `Should the assistant follow the playbook "${name}" to answer the user's latest message?`,
      'Answer yes only if the playbook clearly applies to what the user is asking for right now.',
      `Playbook: ${clipDescription(description, DESCRIPTION_LIMIT)}`,
    ].join(' '),
  };
}

type Env = Readonly<Record<string, string | undefined>>;

export function isDeciderConfigured(env: Env = process.env): boolean {
  return Boolean(env.OPENROUTER_DEFAULT_API_KEY?.trim());
}

/** OPENROUTER_BASE_URL names the v1 API; decisions live beside it under /alpha. */
function decisionsUrl(env: Env): string {
  const base = env.OPENROUTER_BASE_URL?.trim() || 'https://openrouter.ai/api/v1';
  return `${base.replace(/\/+$/, '').replace(/\/v1$/, '')}/alpha/decisions`;
}

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export async function askDecider(
  { query, candidates }: { readonly query: string; readonly candidates: readonly SkillCandidate[] },
  { signal, env = process.env, fetchImpl = fetch }: { signal?: AbortSignal; env?: Env; fetchImpl?: typeof fetch } = {},
): Promise<Decision> {
  const response = await fetchImpl(decisionsUrl(env), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${env.OPENROUTER_DEFAULT_API_KEY?.trim()}`,
    },
    body: JSON.stringify({
      model: ROUTER_MODEL,
      // Zero data retention, and no fallback to an endpoint that keeps data.
      provider: { zdr: true, data_collection: 'deny', allow_fallbacks: false },
      state: query,
      questions: Object.fromEntries(candidates.map((candidate, i) => [`q${i}`, buildQuestion(candidate)])),
    }),
    signal,
  });
  if (!response.ok) throw new DeciderHttpError(response.status);

  const body = (await response.json()) as {
    model?: unknown;
    answers?: Record<string, { noul?: unknown } | undefined>;
    usage?: { input_tokens?: unknown; cost?: unknown };
  };
  const scores: Record<string, number> = {};
  candidates.forEach((candidate, i) => {
    const p = finite(body.answers?.[`q${i}`]?.noul);
    if (p !== undefined && p >= 0 && p <= 1) scores[candidate.commandId] = p;
  });
  return {
    calibrated: body.model === CALIBRATED_CHECKPOINT,
    scores,
    inputTokens: finite(body.usage?.input_tokens),
    costUsd: finite(body.usage?.cost),
  };
}

/** The skills whose score clears the threshold, best first, at most MAX_SELECTED. */
export function selectSkills(candidates: readonly SkillCandidate[], decision: Decision): SkillCandidate[] {
  if (!decision.calibrated) return [];
  const score = (candidate: SkillCandidate) => decision.scores[candidate.commandId] ?? 0;
  return candidates
    .filter((candidate) => score(candidate) >= SELECT_THRESHOLD)
    .sort((x, y) => score(y) - score(x) || x.name.localeCompare(y.name))
    .slice(0, MAX_SELECTED);
}
