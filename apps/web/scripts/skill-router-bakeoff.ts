#!/usr/bin/env bun
/**
 * Skill router bake-off: score eval-harness's router label set with the real
 * two-stage router (stage A embeddings + stage B decision model), fit the
 * thresholds on the dev split and report the held-out test split.
 *
 *   # the candidate skills: the current registry, or a JSON file [{trigger, description, examples, kind}]
 *   bun scripts/skill-router-bakeoff.ts dump-skills --out skills.json
 *
 *   # one run per decider; resumable (skips ids already in --out)
 *   bun scripts/skill-router-bakeoff.ts score --eval router-eval.jsonl --skills skills.json \
 *       --decider self-hosted|jev|pplx-decider|clef|reranker --out scored-<decider>.jsonl \
 *       [--onprem] [--limit N] [--concurrency 4] [--reuse-shortlist scored-<other>.jsonl]
 *   (--reuse-shortlist takes stage A, each turn's shortlist and cosines, from an earlier run with the same
 *   embedder and skills, and calls only the decider: deciders are compared on identical shortlists, and no
 *   embedding model has to run again.)
 *   (--eval is eval-harness's published set: one row per turn with its query, the history the labellers saw,
 *   the gold skills and the dev/test split, so the numbers line up with `eval-router.ts score --split test`.)
 *
 *   # the table for the PR, plus eval-harness predictions files for `eval-router.ts score`
 *   bun scripts/skill-router-bakeoff.ts report --run d1=scored-self-hosted.jsonl --run jev=scored-jev.jsonl \
 *       --out report.md [--predictions-dir preds/] [--ids-out common-ids.json]
 *   (every run is restricted to the turns all runs scored; --ids-out writes them, to filter the eval set for
 *   `eval-router.ts score`.)
 *
 * Endpoints and keys come from the same env the server reads (see
 * src/lib/ai/skill-router/config.ts); the deployment mode is taken as cloud
 * unless --onprem. Turns and labels never leave this machine except as
 * decision requests to the configured decider (hosted deciders are sent with
 * zero-data-retention routing where the provider supports it).
 */
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BUILTIN_SKILLS } from '@pagespace/lib/commands/command-core';
import { resolveRouterConfig, type DeciderKind } from '@/lib/ai/skill-router/config';
import { createEmbedder } from '@/lib/ai/skill-router/embedder';
import { createSystemOneDecider } from '@/lib/ai/skill-router/deciders/system-one';
import { createRerankerDecider } from '@/lib/ai/skill-router/deciders/reranker';
import { shortlist, SHORTLIST_SIZE } from '@/lib/ai/skill-router/shortlist';
import { buildRouterQuery } from '@/lib/ai/skill-router/query';
import { skillDocumentText, type SkillDocument } from '@/lib/ai/skill-router/skill-document';
import type { ScoredTurn } from '@/lib/ai/skill-router/eval/metrics';
import { dropLeakedTurns, renderBakeoffReport, toHarnessPredictions } from '@/lib/ai/skill-router/eval/bakeoff';
import { fitThresholds } from '@/lib/ai/skill-router/eval/metrics';
import { splitOfTurn, type Split } from '@/lib/ai/skill-router/eval/bakeoff';

/** eval-harness `router-eval.jsonl` row. */
interface EvalRow {
  id: string;
  conversationId: string;
  split: Split;
  query: string;
  history: { role: 'user' | 'assistant'; text: string }[];
  /** Gold skills; [] = no skill. */
  skills: string[];
}
interface CandidateSkill extends SkillDocument {
  kind?: 'builtin' | 'user';
}
interface ScoredRow extends ScoredTurn {
  latencyMs: number;
  modelVersion: string;
  split: Split;
}

type Flags = Map<string, string[]>;
function parseFlags(argv: string[]): Flags {
  const flags: Flags = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const value = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    flags.set(key, [...(flags.get(key) ?? []), value]);
  }
  return flags;
}
const one = (f: Flags, k: string, d?: string): string => {
  const v = f.get(k)?.[0] ?? d;
  if (v === undefined) throw new Error(`--${k} is required`);
  return v;
};
const readJsonl = async <T>(path: string): Promise<T[]> =>
  existsSync(path) ? (await readFile(path, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as T) : [];

function registrySkills(): CandidateSkill[] {
  return BUILTIN_SKILLS.map((s) => ({
    trigger: s.trigger,
    description: s.description,
    examples: [],
    kind: 'builtin' as const,
  }));
}

async function cmdDumpSkills(flags: Flags) {
  await writeFile(one(flags, 'out'), JSON.stringify(registrySkills(), null, 2));
}

async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

async function cmdScore(flags: Flags) {
  const kind = one(flags, 'decider') as DeciderKind;
  const config = resolveRouterConfig(
    { ...process.env, SKILL_ROUTER_DECIDER: kind },
    flags.has('onprem') ? 'onprem' : 'cloud',
  );
  const reused = flags.has('reuse-shortlist')
    ? new Map((await readJsonl<ScoredRow>(one(flags, 'reuse-shortlist'))).map((r) => [r.id, r.candidates]))
    : null;
  if (!reused && !config.embedder) throw new Error('No embedder: set SKILL_ROUTER_EMBEDDINGS_URL (or OLLAMA_BASE_URL)');
  if (!config.decider) throw new Error(`Decider "${kind}" is not configured: see the env list in config.ts`);

  const skills: CandidateSkill[] = flags.has('skills')
    ? JSON.parse(await readFile(one(flags, 'skills'), 'utf8'))
    : registrySkills();
  const allRows = await readJsonl<EvalRow>(one(flags, 'eval'));
  const unleaked = dropLeakedTurns(
    allRows.map((r) => ({ ...r, text: r.query })),
    skills.flatMap((s) => s.examples),
  );
  const turns = unleaked.slice(0, Number(one(flags, 'limit', '1000000')));
  const out = one(flags, 'out');
  const done = new Set((await readJsonl<ScoredRow>(out)).map((r) => r.id));

  const decider = config.decider.type === 'reranker' ? createRerankerDecider(config.decider) : createSystemOneDecider(config.decider);
  let stageA: (queryText: string, turnId: string) => Promise<{ trigger: string; cosine: number }[] | undefined>;
  if (reused) {
    stageA = async (_queryText, turnId) => reused.get(turnId)?.map(({ trigger, cosine }) => ({ trigger, cosine }));
  } else {
    const embedder = createEmbedder(config.embedder!);
    const vectors = await embedder.embedDocuments(skills.map(skillDocumentText));
    const indexed = skills.map((s, i) => ({ trigger: s.trigger, vector: vectors[i] }));
    stageA = async (queryText) => shortlist(await embedder.embedQuery(queryText), indexed, { k: SHORTLIST_SIZE });
  }
  const byTrigger = new Map(skills.map((s) => [s.trigger, s]));

  console.log(`${turns.length} labelled turns (${allRows.length - unleaked.length} dropped as example leaks), ${done.size} already scored`);
  let finished = 0;
  await mapLimit(turns.filter((t) => !done.has(t.id)), Number(one(flags, 'concurrency', '4')), async (turn) => {
    const messages = [
      ...turn.history.map((c, i) => ({ id: `c${i}`, role: c.role, parts: [{ type: 'text' as const, text: c.text }] })),
      { id: 'u', role: 'user' as const, parts: [{ type: 'text' as const, text: turn.query }] },
    ];
    const query = buildRouterQuery(messages);
    if (!query) return;
    const started = performance.now();
    try {
      const short = await stageA(query.text, turn.id);
      if (!short) throw new Error('no reusable shortlist for this turn');
      const decision = await decider.decide({ state: query.text, candidates: short.map((s) => byTrigger.get(s.trigger)!) });
      const row: ScoredRow = {
        id: turn.id,
        conversationId: turn.conversationId,
        gold: turn.skills.filter((g) => g !== 'none'),
        candidates: short.map((s) => ({ trigger: s.trigger, cosine: s.cosine, p: decision.probabilities.get(s.trigger) ?? 0 })),
        latencyMs: Math.round(performance.now() - started),
        modelVersion: decision.modelVersion,
        split: turn.split,
      };
      await appendFile(out, `${JSON.stringify(row)}\n`);
    } catch (error) {
      console.error(`turn ${turn.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    finished += 1;
    if (finished % 25 === 0) console.log(`${finished} scored`);
  });
}

async function cmdReport(flags: Flags) {
  const skills: CandidateSkill[] = flags.has('skills') ? JSON.parse(await readFile(one(flags, 'skills'), 'utf8')) : registrySkills();
  const kinds = new Map(skills.map((s) => [s.trigger, s.kind ?? 'builtin']));
  const loaded: { name: string; rows: ScoredRow[] }[] = [];
  for (const spec of flags.get('run') ?? []) {
    const [name, path] = spec.split('=');
    loaded.push({ name, rows: await readJsonl<ScoredRow>(path) });
  }
  // Compare every run on the same turns: a run with examples drops the turns its examples leak.
  const common = loaded.reduce<Set<string> | null>(
    (ids, run) => (ids ? new Set(run.rows.map((r) => r.id).filter((id) => ids.has(id))) : new Set(run.rows.map((r) => r.id))),
    null,
  ) ?? new Set<string>();
  const ids = one(flags, 'ids-out', '');
  if (ids) await writeFile(ids, JSON.stringify([...common]));
  console.log(`${common.size} turns scored by every run`);
  const runs = [];
  for (const { name, rows: all } of loaded) {
    const rows = all.filter((r) => common.has(r.id));
    runs.push({ name, scored: rows, latenciesMs: rows.map((r) => r.latencyMs), kinds });
    const dir = flags.get('predictions-dir')?.[0];
    if (dir) {
      await mkdir(dir, { recursive: true });
      const fit = fitThresholds(rows.filter((r) => splitOfTurn(r) === 'dev'));
      await writeFile(join(dir, `${name}.json`), JSON.stringify(toHarnessPredictions(rows, fit?.minCosine ?? 1.01)));
    }
  }
  const report = renderBakeoffReport(runs);
  await writeFile(one(flags, 'out'), `${report}\n`);
  console.log(report);
}

const [command, ...rest] = process.argv.slice(2);
const flags = parseFlags(rest);
const commands: Record<string, (f: Flags) => Promise<void>> = { 'dump-skills': cmdDumpSkills, score: cmdScore, report: cmdReport };
if (!commands[command]) {
  console.error('usage: skill-router-bakeoff.ts dump-skills|score|report [flags] (see the header)');
  process.exit(1);
}
await commands[command](flags);
