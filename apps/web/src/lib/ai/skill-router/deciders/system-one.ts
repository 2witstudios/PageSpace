/**
 * One client for every "System One" decision model. TypeSafe Jev, Perplexity
 * Decider (OpenRouter `/decisions`), Cloudflare Clef and Liquid d1 all take
 * `{ model, state, questions }` and answer a `noul` question with P(yes). Each
 * shortlisted skill becomes one noul question, so a turn is a single request.
 *
 * Per-candidate yes/no instead of one forced choice: a forced choice always
 * returns the "least wrong" option (Jev flagged 0 of 30 out-of-scope turns), and
 * accuracy falls as options grow. Independent yes/no questions let every
 * candidate be "no", which is the right answer on ~90% of turns.
 */

import { clipDescription } from '@pagespace/lib/commands/command-core';
import type { Decider, DecisionCandidate, DecisionResult } from './types';

const DESCRIPTION_LIMIT = 600;

export interface DecisionQuestion {
  readonly type: 'noul';
  readonly instructions: string;
}

/**
 * The question for one candidate: the playbook's description and nothing else.
 * Example requests (in the instructions or the noul criteria) lowered set F1 in
 * the bake-off. User skill descriptions are user-authored, so they are flattened
 * to one line and clipped: they may shape the yes/no answer, never the
 * structure of the request.
 */
export function buildDecisionQuestion(candidate: DecisionCandidate): DecisionQuestion {
  return {
    type: 'noul',
    instructions: [
      `Should the assistant follow the playbook "${candidate.trigger}" to answer the user's latest message?`,
      'Answer yes only if the playbook clearly applies to what the user is asking for right now.',
      `Playbook: ${clipDescription(candidate.description, DESCRIPTION_LIMIT)}`,
    ].join(' '),
  };
}

export interface SystemOneConfig {
  /** Short provider name, the first half of the calibration key. */
  readonly kind: string;
  readonly url: string;
  readonly model: string;
  readonly apiKey?: string;
  /** Provider-specific request fields, e.g. OpenRouter's zero-retention routing. */
  readonly extraBody?: Record<string, unknown>;
  readonly fetchImpl?: typeof fetch;
}

interface SystemOneBody {
  model?: unknown;
  answers?: Record<string, { noul?: unknown } | undefined>;
  /** Cloudflare wraps every Workers AI response as `{ result, success }`. */
  result?: SystemOneBody;
}

export function createSystemOneDecider({
  kind,
  url,
  model,
  apiKey,
  extraBody = {},
  fetchImpl = fetch,
}: SystemOneConfig): Decider {
  return {
    kind,
    async decide({ state, candidates }, signal): Promise<DecisionResult> {
      if (candidates.length === 0) return { modelVersion: `${kind}:${model}`, probabilities: new Map() };

      const questions = Object.fromEntries(
        candidates.map((candidate, i) => [
          `q${i}`,
          buildDecisionQuestion(candidate),
        ]),
      );
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ ...extraBody, model, state, questions }),
        signal,
      });
      if (!response.ok) throw new Error(`${kind} decision request failed: HTTP ${response.status}`);

      const raw = (await response.json()) as SystemOneBody;
      const body = raw.result && raw.answers === undefined ? raw.result : raw;
      const answeredBy = typeof body.model === 'string' && body.model ? body.model : model;

      const probabilities = new Map<string, number>();
      candidates.forEach((candidate, i) => {
        const p = body.answers?.[`q${i}`]?.noul;
        if (typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 1) {
          probabilities.set(candidate.trigger, p);
        }
      });
      return { modelVersion: `${kind}:${answeredBy}`, probabilities };
    },
  };
}
