/**
 * The two-stage router for one turn: embed the query, shortlist the permitted
 * skills by cosine (stage A), ask the decision model one yes/no per shortlisted
 * skill (stage B), and keep what clears the fitted thresholds.
 *
 * Fail-open everywhere: a deadline (~250ms), an HTTP error, a 429, a missing
 * calibration, all mean "inject nothing" for this turn. The agent still has
 * tool_search + load_skill. This never throws.
 */

import type { UIMessage } from 'ai';
import { buildRouterQuery } from './query';
import { shortlist, SHORTLIST_SIZE, type IndexedSkill } from './shortlist';
import { gateDecisions, type ScoredCandidate } from './gate';
import { skillDocumentKey, skillDocumentText, type SkillDocument } from './skill-document';
import { ROUTER_CALIBRATIONS, calibrationKey, type Calibration } from './calibration';
import type { Embedder } from './embedder';
import type { Decider } from './deciders/types';

export const ROUTER_TIMEOUT_MS = 250;

export type RouteStatus =
  | 'selected'
  | 'abstained'
  | 'uncalibrated'
  | 'no-query'
  | 'no-skills'
  | 'no-router'
  | 'timeout'
  | 'error';

export interface RouteOutcome {
  readonly status: RouteStatus;
  /** Triggers to inject, best first. [] unless status is 'selected'. */
  readonly selected: readonly string[];
  readonly latencyMs: number;
  readonly modelVersion?: string;
  /** Every shortlisted candidate with its scores (p = 0 when the model gave none). */
  readonly candidates?: readonly ScoredCandidate[];
  readonly error?: string;
}

/** Document vectors by model + content hash, so an edited skill re-embeds and nothing else does. */
export interface VectorCache {
  get(key: string): readonly number[] | undefined;
  set(key: string, vector: readonly number[]): void;
}

export function createVectorCache(maxEntries = 4_096): VectorCache {
  const entries = new Map<string, readonly number[]>();
  return {
    get(key) {
      const vector = entries.get(key);
      if (vector) {
        entries.delete(key);
        entries.set(key, vector);
      }
      return vector;
    },
    set(key, vector) {
      entries.delete(key);
      entries.set(key, vector);
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value as string);
    },
  };
}

const processCache = createVectorCache();

export interface RouteInput {
  readonly messages: readonly UIMessage[];
  /** Candidates, already filtered to what this agent may use. */
  readonly skills: readonly SkillDocument[];
  readonly embedder: Embedder;
  readonly decider: Decider;
  readonly calibrations?: Readonly<Record<string, Calibration>>;
  readonly cache?: VectorCache;
  readonly timeoutMs?: number;
  readonly shortlistSize?: number;
  readonly now?: () => number;
}

async function indexSkills(
  skills: readonly SkillDocument[],
  embedder: Embedder,
  cache: VectorCache,
  signal: AbortSignal,
): Promise<IndexedSkill[]> {
  const keys = skills.map((skill) => skillDocumentKey(embedder.model, skill));
  const missing = skills.map((skill, i) => ({ skill, key: keys[i] })).filter(({ key }) => !cache.get(key));
  if (missing.length > 0) {
    const vectors = await embedder.embedDocuments(missing.map(({ skill }) => skillDocumentText(skill)), signal);
    missing.forEach(({ key }, i) => cache.set(key, vectors[i]));
  }
  return skills.flatMap((skill, i) => {
    const vector = cache.get(keys[i]);
    return vector ? [{ trigger: skill.trigger, vector }] : [];
  });
}

export async function routeSkills(input: RouteInput): Promise<RouteOutcome> {
  const now = input.now ?? (() => performance.now());
  const started = now();
  const elapsed = () => Math.round(now() - started);

  const query = buildRouterQuery(input.messages);
  if (!query) return { status: 'no-query', selected: [], latencyMs: elapsed() };
  if (input.skills.length === 0) return { status: 'no-skills', selected: [], latencyMs: elapsed() };

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve('timeout');
    }, input.timeoutMs ?? ROUTER_TIMEOUT_MS);
  });

  const work = (async (): Promise<RouteOutcome> => {
    const cache = input.cache ?? processCache;
    const [queryVector, indexed] = await Promise.all([
      input.embedder.embedQuery(query.text, controller.signal),
      indexSkills(input.skills, input.embedder, cache, controller.signal),
    ]);
    const short = shortlist(queryVector, indexed, { k: input.shortlistSize ?? SHORTLIST_SIZE });
    const byTrigger = new Map(input.skills.map((skill) => [skill.trigger, skill]));
    const decision = await input.decider.decide(
      { state: query.text, candidates: short.map((entry) => byTrigger.get(entry.trigger)!) },
      controller.signal,
    );
    const candidates = short.map((entry) => ({
      trigger: entry.trigger,
      cosine: entry.cosine,
      p: decision.probabilities.get(entry.trigger) ?? 0,
    }));
    const thresholds = (input.calibrations ?? ROUTER_CALIBRATIONS)[
      calibrationKey(input.embedder.model, decision.modelVersion)
    ];
    const base = { latencyMs: elapsed(), modelVersion: decision.modelVersion, candidates };
    if (!thresholds) return { ...base, status: 'uncalibrated', selected: [] };
    const selected = gateDecisions(candidates, thresholds);
    return { ...base, status: selected.length ? 'selected' : 'abstained', selected };
  })();

  try {
    const result = await Promise.race([work, deadline]);
    if (result === 'timeout') {
      work.catch(() => undefined);
      return { status: 'timeout', selected: [], latencyMs: elapsed() };
    }
    return result;
  } catch (error) {
    return {
      status: 'error',
      selected: [],
      latencyMs: elapsed(),
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}
