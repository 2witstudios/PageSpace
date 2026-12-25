#!/usr/bin/env bun
/**
 * Agent quality metrics: measure how well PageSpace agents use what they have,
 * before and after a change (new skills, harness fixes, prompt changes).
 *
 *   PAGESPACE_TOKEN=mcp_... bun scripts/agent-quality-metrics.ts --since 2026-12-01 --out reports/after
 *   bun scripts/agent-quality-metrics.ts --from-dir /path/to/audit/convos --out reports/baseline
 *   bun scripts/agent-quality-metrics.ts --since 2026-12-15 --baseline reports/baseline/report.json
 *
 * Reads transcripts through the PageSpace SDK (every agent the key can reach,
 * plus the global assistant with an all-drives key) or from saved JSON, and
 * writes `report.json` (every number, per conversation too) and `report.md`
 * (tables per model / agent / source, evidence ids, metric definitions).
 * Metric logic lives in `lib/agent-quality-metrics/` and is unit-tested.
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parseMetricsArgs, USAGE, type MetricsArgs } from './lib/agent-quality-metrics/args';
import { buildReport, type Report } from './lib/agent-quality-metrics/aggregate';
import { collectTranscripts } from './lib/agent-quality-metrics/collect';
import { fromAuditFile } from './lib/agent-quality-metrics/load';
import type { Transcript } from './lib/agent-quality-metrics/metrics';
import { renderMarkdown } from './lib/agent-quality-metrics/report';

async function loadFromDir(dir: string, args: MetricsArgs): Promise<Transcript[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.json'));
  const transcripts: Transcript[] = [];
  for (const file of files) {
    const transcript = fromAuditFile(basename(file, '.json'), JSON.parse(await readFile(join(dir, file), 'utf8')));
    if (!transcript) continue;
    if (args.agentIds && (!transcript.agentId || !args.agentIds.includes(transcript.agentId))) continue;
    if (args.since && (!transcript.updatedAt || transcript.updatedAt < args.since)) continue;
    if (args.until && transcript.updatedAt && transcript.updatedAt >= args.until) continue;
    transcripts.push(transcript);
  }
  return transcripts;
}

async function fetchViaSdk(args: MetricsArgs): Promise<Transcript[]> {
  const token = process.env.PAGESPACE_TOKEN;
  if (!token) throw new Error('Set PAGESPACE_TOKEN (an all-drives key reads global-assistant conversations too), or pass --from-dir.');
  const baseUrl = process.env.PAGESPACE_HOST ?? 'https://pagespace.ai';
  // The SDK is a workspace package not linked into the root, so it is loaded from source.
  const { PageSpaceClient, StaticTokenProvider } = await import('../packages/sdk/src/index.js');
  const { metricsClient } = await import('./lib/agent-quality-metrics/global-chats');
  const client = metricsClient(new PageSpaceClient({ baseUrl, auth: new StaticTokenProvider(token) }));
  return collectTranscripts(client, {
    since: args.since,
    until: args.until,
    agentIds: args.agentIds,
    maxPerAgent: args.maxPerAgent,
    includeGlobal: args.includeGlobal,
    onWarning: (message) => console.warn(`warning: ${message}`),
    onProgress: (message) => console.error(message),
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const args = parseMetricsArgs(argv);
  const transcripts = args.fromDir ? await loadFromDir(args.fromDir, args) : await fetchViaSdk(args);

  if (args.saveTranscripts) {
    await mkdir(args.saveTranscripts, { recursive: true });
    for (const t of transcripts) await writeFile(join(args.saveTranscripts, `${t.id}.json`), JSON.stringify(t));
  }

  const report = buildReport(transcripts, {
    generatedAt: new Date().toISOString(),
    source: args.fromDir ? `dir:${args.fromDir}` : process.env.PAGESPACE_HOST ?? 'https://pagespace.ai',
    ...(args.since && { since: args.since }),
    ...(args.until && { until: args.until }),
    ...(args.agentIds && { agentIds: args.agentIds }),
    ...(args.maxPerAgent && { maxPerAgent: args.maxPerAgent }),
    includeGlobal: args.includeGlobal && !args.fromDir,
  });
  const baseline = args.baseline ? (JSON.parse(await readFile(args.baseline, 'utf8')) as Report) : undefined;

  await mkdir(args.outDir, { recursive: true });
  await writeFile(join(args.outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(args.outDir, 'report.md'), renderMarkdown(report, { baseline }));
  console.log(`${transcripts.length} conversations → ${join(args.outDir, 'report.md')}, ${join(args.outDir, 'report.json')}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
