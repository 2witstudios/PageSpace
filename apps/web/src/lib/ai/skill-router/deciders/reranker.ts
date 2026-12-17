/**
 * The no-GPU onprem decider: a cross-encoder reranker (bge-reranker-v2-m3, or a
 * fine-tune of it) served by Hugging Face TEI's CPU image. It reads the query and
 * each skill document together and returns a relevance in [0, 1]
 * (`raw_scores: false` applies the sigmoid), which the same fitted tau gates.
 */

import type { Decider, DecisionCandidate, DecisionResult } from './types';
import { skillDocumentText } from '../skill-document';

export function rerankDocument(candidate: DecisionCandidate): string {
  return skillDocumentText(candidate);
}

export interface RerankerConfig {
  readonly url: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
}

export function createRerankerDecider({ url, model, apiKey, fetchImpl = fetch }: RerankerConfig): Decider {
  const endpoint = `${url.replace(/\/+$/, '')}/rerank`;
  return {
    kind: 'reranker',
    async decide({ state, candidates }, signal): Promise<DecisionResult> {
      const modelVersion = `reranker:${model}`;
      if (candidates.length === 0) return { modelVersion, probabilities: new Map() };
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          query: state,
          texts: candidates.map(rerankDocument),
          raw_scores: false,
          return_text: false,
          truncate: true,
        }),
        signal,
      });
      if (!response.ok) throw new Error(`reranker request failed: HTTP ${response.status}`);
      const rows = (await response.json()) as { index?: unknown; score?: unknown }[];
      const probabilities = new Map<string, number>();
      for (const row of Array.isArray(rows) ? rows : []) {
        if (typeof row.index !== 'number' || typeof row.score !== 'number') continue;
        const candidate = candidates[row.index];
        if (candidate && row.score >= 0 && row.score <= 1) probabilities.set(candidate.trigger, row.score);
      }
      return { modelVersion, probabilities };
    },
  };
}
