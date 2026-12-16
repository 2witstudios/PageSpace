#!/usr/bin/env bun
/**
 * Router eval: a label set built from real user turns, and a scorer any
 * router can be measured with. See apps/web/ai-evals/README.md.
 *
 *   bun scripts/eval-router.ts extract --convos <audit>/convos --out <dir>/turns.jsonl
 *   bun scripts/eval-router.ts label --turns <dir>/turns.jsonl --out <dir>/labels.jsonl --env-file .env
 *       [--labeler-a anthropic/claude-sonnet-5.5] [--labeler-b openai/gpt-6.2-sol]
 *       [--adjudicator anthropic/claude-opus-5.5] [--limit N] [--concurrency 6]
 *     (model ids are OpenRouter ids; prefix glm: or google: for those providers' own endpoints, claude: for the local claude CLI)
 *   bun scripts/eval-router.ts agreement --labels <dir>/labels.jsonl
 *   bun scripts/eval-router.ts disagreements --labels <dir>/labels.jsonl --turns <dir>/turns.jsonl --out <dir>/disagreements.md
 *       --labeler-a M --labeler-b M --adjudicator M   # the models the labels came from
 *   bun scripts/eval-router.ts export --labels <dir>/labels.jsonl --turns <dir>/turns.jsonl --out <dir>/router-eval.jsonl
 *       [--user-skills a,b]           # the published set: one row per turn, dev/test split by conversation
 *   bun scripts/eval-router.ts score (--eval <dir>/router-eval.jsonl [--split test] | --labels <dir>/labels.jsonl)
 *       --predictions preds.json [--tau 0.5 | --fit-tau 0.9 [--fit-on dev]] [--user-skills a,b] [--out report.md]
 *   bun scripts/eval-router.ts baseline (--eval <dir>/router-eval.jsonl | --labels <dir>/labels.jsonl) --out preds.json   # always abstain
 *
 * `label` is resumable: it skips turns already in --out.
 * Predictions: JSON array of { id, candidates: [{ skill, p }] } (see router-score.ts).
 */
import { existsSync } from 'node:fs';
import { appendFile, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fromAuditFile } from './lib/agent-quality-metrics/load';
import type { Transcript } from './lib/agent-quality-metrics/metrics';
import { complete, ENDPOINT_KEY_NAMES, mapLimit, parseEnvKeys, resolveEndpoint } from './lib/eval-harness/openrouter';
import {
  buildAdjudicationPrompt,
  buildLabelPrompt,
  extractRouterTurns,
  exportRouterEval,
  goldOf,
  parseLabels,
  renderDisagreements,
  type RouterEvalRow,
  resolveGold,
  type LabeledTurn,
  type RouterTurn,
} from './lib/eval-harness/router-labels';
import { fitTau, renderRouterReport, scoreRouter, type RouterPrediction } from './lib/eval-harness/router-score';
import { NONE, ROUTER_TAXONOMY, SKILL_IDS } from './lib/eval-harness/router-taxonomy';
import { cohensKappa } from './lib/eval-harness/stats';

type Flags = Map<string, string>;
const parseFlags = (argv: string[]): Flags => {
  const flags: Flags = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!flag.startsWith('--')) continue;
    const value = argv[i + 1];
    if (value !== undefined && !value.startsWith('--')) {
      flags.set(flag.slice(2), value);
      i += 1;
    } else {
      flags.set(flag.slice(2), 'true');
    }
  }
  return flags;
};
const need = (f: Flags, k: string, d?: string) => {
  const v = f.get(k) ?? d;
  if (v === undefined) throw new Error(`--${k} is required`);
  return v;
};
const readJsonl = async <T>(path: string): Promise<T[]> =>
  existsSync(path) ? (await readFile(path, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as T) : [];

async function loadKeys(flags: Flags): Promise<Record<string, string>> {
  const file = flags.get('env-file');
  const keys = file ? parseEnvKeys(await readFile(file, 'utf8'), ENDPOINT_KEY_NAMES) : {};
  for (const k of ENDPOINT_KEY_NAMES) if (process.env[k]) keys[k] = process.env[k] as string;
  return keys;
}

async function cmdExtract(flags: Flags) {
  const dir = need(flags, 'convos');
  const transcripts: Transcript[] = [];
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.json'))) {
    const t = fromAuditFile(basename(file, '.json'), JSON.parse(await readFile(join(dir, file), 'utf8')));
    if (t) transcripts.push(t);
  }
  const turns = extractRouterTurns(transcripts);
  await writeFile(need(flags, 'out'), `${turns.map((t) => JSON.stringify(t)).join('\n')}\n`);
  console.log(`${turns.length} distinct user turns from ${transcripts.length} conversations → ${need(flags, 'out')}`);
}

async function cmdLabel(flags: Flags) {
  const keys = await loadKeys(flags);
  const out = need(flags, 'out');
  const a = need(flags, 'labeler-a', 'anthropic/claude-sonnet-5.5');
  const b = need(flags, 'labeler-b', 'openai/gpt-6.2-sol');
  const adj = need(flags, 'adjudicator', 'anthropic/claude-opus-5.5');
  const done = new Set((await readJsonl<LabeledTurn>(out)).map((l) => l.id));
  let turns = (await readJsonl<RouterTurn>(need(flags, 'turns'))).filter((t) => !done.has(t.id));
  if (flags.has('limit')) turns = turns.slice(0, Number(flags.get('limit')));
  console.error(`labeling ${turns.length} turns (A=${a}, B=${b}, adjudicator=${adj}); ${done.size} already done`);
  const endpoint = (spec: string) => {
    const e = resolveEndpoint(spec, keys);
    if (!e) throw new Error(`No key for ${spec} (OpenRouter ids need OPENROUTER_DEFAULT_API_KEY, glm: GLM_CODER_DEFAULT_API_KEY, google: GOOGLE_AI_DEFAULT_API_KEY; claude: needs the claude CLI signed in)`);
    return e;
  };
  const endpoints = new Map([a, b, adj].map((spec) => [spec, endpoint(spec)]));
  const ask = async (spec: string, prompt: string) => {
    const e = endpoints.get(spec) ?? endpoint(spec);
    const { text } = await complete(e, [{ role: 'user', content: prompt }], { json: true, maxTokens: 300 });
    return parseLabels(text).labels;
  };
  let n = 0;
  await mapLimit(turns, Number(need(flags, 'concurrency', '6')), async (turn) => {
    try {
      const prompt = buildLabelPrompt(turn);
      const [la, lb] = await Promise.all([ask(a, prompt), ask(b, prompt)]);
      const agreed = la.length === lb.length && la.every((x) => lb.includes(x));
      const gold = resolveGold(turn, la, lb, agreed ? undefined : await ask(adj, buildAdjudicationPrompt(turn, la, lb)));
      await appendFile(out, `${JSON.stringify(gold)}\n`);
      n += 1;
      if (n % 25 === 0) console.error(`  ${n}/${turns.length}`);
    } catch (error) {
      console.error(`  ${turn.id}: ${error instanceof Error ? error.message : error}`);
    }
  });
  await cmdAgreement(flags, out);
}

async function cmdAgreement(flags: Flags, path = need(flags, 'labels')) {
  const labels = await readJsonl<LabeledTurn>(path);
  const anySkill = (l: string[]) => (l.includes(NONE) ? 'none' : 'skill');
  const exact = labels.filter((l) => l.agreement === 'agreed').length;
  const perSkillKappa = SKILL_IDS.map((s) => cohensKappa(labels.map((l) => String(l.labelerA.includes(s))), labels.map((l) => String(l.labelerB.includes(s)))));
  const valid = perSkillKappa.filter((k): k is number => k !== null && Number.isFinite(k));
  const goldCounts = new Map<string, number>();
  for (const l of labels) for (const g of l.gold) goldCounts.set(g, (goldCounts.get(g) ?? 0) + 1);
  console.log(`${labels.length} labeled turns`);
  if (labels.length === 0) return;
  console.log(`  exact set agreement: ${((exact / labels.length) * 100).toFixed(1)}% (${labels.length - exact} adjudicated)`);
  console.log(`  kappa none-vs-skill: ${cohensKappa(labels.map((l) => anySkill(l.labelerA)), labels.map((l) => anySkill(l.labelerB)))?.toFixed(3)}`);
  console.log(`  mean per-skill kappa: ${valid.length ? (valid.reduce((s, k) => s + k, 0) / valid.length).toFixed(3) : '—'}`);
  console.log(`  gold distribution: ${[...goldCounts].sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k} ${v}`).join(', ')}`);
}

async function cmdDisagreements(flags: Flags) {
  const labels = await readJsonl<LabeledTurn>(need(flags, 'labels'));
  const turns = await readJsonl<RouterTurn>(need(flags, 'turns'));
  const out = need(flags, 'out');
  await writeFile(out, renderDisagreements(labels, turns, { labelerA: need(flags, 'labeler-a'), labelerB: need(flags, 'labeler-b'), adjudicator: need(flags, 'adjudicator') }));
  const n = labels.filter((l) => l.agreement === 'adjudicated').length;
  console.log(`${n} of ${labels.length} turns disagreed → ${out}`);
}

const kindOfFor = (flags: Flags) => {
  const userSkills = new Set((flags.get('user-skills') ?? '').split(',').filter(Boolean));
  const builtin = new Set(ROUTER_TAXONOMY.map((s) => s.id));
  return (s: string) => (userSkills.has(s) || !builtin.has(s) ? ('user' as const) : ('builtin' as const));
};

async function cmdExport(flags: Flags) {
  const rows = exportRouterEval(await readJsonl<RouterTurn>(need(flags, 'turns')), await readJsonl<LabeledTurn>(need(flags, 'labels')), { kindOf: kindOfFor(flags) });
  await writeFile(need(flags, 'out'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const dev = rows.filter((r) => r.split === 'dev').length;
  console.log(`${rows.length} rows (${dev} dev, ${rows.length - dev} test; ${rows.filter((r) => r.skills.length === 0).length} no-skill) → ${need(flags, 'out')}`);
}

/** Gold turns from --eval (optionally one split) or from raw --labels. */
async function goldTurns(flags: Flags, split?: string): Promise<Array<{ id: string; gold: string[] }>> {
  if (flags.has('eval')) {
    const rows = await readJsonl<RouterEvalRow>(need(flags, 'eval'));
    return rows.filter((r) => !split || r.split === split).map((r) => ({ id: r.id, gold: goldOf(r) }));
  }
  return (await readJsonl<LabeledTurn>(need(flags, 'labels'))).map((l) => ({ id: l.id, gold: l.gold }));
}

async function cmdScore(flags: Flags) {
  const labels = await goldTurns(flags, flags.get('split'));
  const predictions = JSON.parse(await readFile(need(flags, 'predictions'), 'utf8')) as RouterPrediction[];
  const extra: string[] = [];
  if (flags.has('split')) extra.push(`Split: ${flags.get('split')} (${labels.length} turns).`, '');
  let tau = Number(flags.get('tau') ?? 0.5);
  if (flags.has('fit-tau')) {
    const target = Number(flags.get('fit-tau'));
    const fitOn = flags.get('fit-on');
    const fitLabels = fitOn ? await goldTurns(flags, fitOn) : labels;
    const fit = fitTau(predictions, fitLabels, target);
    const where = fitOn ? ` on ${fitOn} (${fitLabels.length} turns)` : '';
    extra.push(fit ? `Fitted tau ${fit.tau}${where} reaches injected precision ${(fit.precision * 100).toFixed(1)}% (recall ${(fit.recall * 100).toFixed(1)}%) — target ${target * 100}%.` : `No tau reaches injected precision ${target * 100}%${where}.`, '');
    if (fit) tau = fit.tau;
  }
  const report = renderRouterReport(basename(need(flags, 'predictions')), scoreRouter(predictions, labels, { tau, kindOf: kindOfFor(flags) }), extra);
  if (flags.has('out')) await writeFile(need(flags, 'out'), report);
  console.log(report);
}

async function cmdBaseline(flags: Flags) {
  const labels = await goldTurns(flags);
  const predictions: RouterPrediction[] = labels.map((l) => ({ id: l.id, candidates: [] }));
  await writeFile(need(flags, 'out'), JSON.stringify(predictions));
  console.log(`always-abstain baseline for ${labels.length} turns → ${need(flags, 'out')}`);
}

const commands: Record<string, (f: Flags) => Promise<void>> = {
  extract: cmdExtract,
  label: cmdLabel,
  agreement: (f) => cmdAgreement(f),
  disagreements: cmdDisagreements,
  export: cmdExport,
  score: cmdScore,
  baseline: cmdBaseline,
};

const [command, ...rest] = process.argv.slice(2);
const run = commands[command ?? ''];
if (!run) {
  console.log('usage: bun scripts/eval-router.ts <extract|label|agreement|disagreements|export|score|baseline> — see the header of this file');
  process.exit(command ? 1 : 0);
}
run(parseFlags(rest)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
