/** Flags for `scripts/agent-quality-metrics.ts`. Pure; throws on anything unknown. */
export interface MetricsArgs {
  since: string | undefined;
  until: string | undefined;
  agentIds: string[] | undefined;
  maxPerAgent: number | undefined;
  includeGlobal: boolean;
  outDir: string;
  baseline: string | undefined;
  saveTranscripts: string | undefined;
  fromDir: string | undefined;
}

export const USAGE = `Usage: bun scripts/agent-quality-metrics.ts [options]

Pulls agent conversations through the PageSpace SDK (PAGESPACE_TOKEN, PAGESPACE_HOST)
and writes report.json + report.md with per-agent and per-model quality metrics.

  --since <ISO date>         only conversations active at or after this date
  --until <ISO date>         only conversations last active before this date
  --agent <pageId>           only this agent (repeatable)
  --max-per-agent <n>        newest n conversations per agent
  --no-global                skip global-assistant conversations
  --from-dir <dir>           measure saved JSON transcripts instead of fetching
  --save-transcripts <dir>   also save every fetched transcript as JSON
  --baseline <report.json>   add a change-vs-baseline table
  --out <dir>                output directory (default ./agent-quality-report)`;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

export function parseMetricsArgs(argv: readonly string[]): MetricsArgs {
  const args: MetricsArgs = {
    since: undefined, until: undefined, agentIds: undefined, maxPerAgent: undefined, includeGlobal: true,
    outDir: 'agent-quality-report', baseline: undefined, saveTranscripts: undefined, fromDir: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const eq = argv[i].indexOf('=');
    const flag = eq === -1 ? argv[i] : argv[i].slice(0, eq);
    const inline = eq === -1 ? undefined : argv[i].slice(eq + 1);
    const value = (): string => {
      const raw = inline ?? argv[++i];
      if (raw === undefined || raw.startsWith('--')) throw new Error(`${flag} needs a value`);
      return raw;
    };
    const date = (): string => {
      const raw = value();
      if (!ISO_DATE.test(raw)) throw new Error(`${flag} needs an ISO date (e.g. 2026-12-01)`);
      return raw;
    };
    switch (flag) {
      case '--since': args.since = date(); break;
      case '--until': args.until = date(); break;
      case '--agent': args.agentIds = [...(args.agentIds ?? []), value()]; break;
      case '--max-per-agent': {
        const raw = value();
        if (!/^[1-9]\d*$/.test(raw)) throw new Error('--max-per-agent needs a positive integer');
        args.maxPerAgent = Number(raw);
        break;
      }
      case '--no-global': args.includeGlobal = false; break;
      case '--out': args.outDir = value(); break;
      case '--baseline': args.baseline = value(); break;
      case '--save-transcripts': args.saveTranscripts = value(); break;
      case '--from-dir': args.fromDir = value(); break;
      default: throw new Error(`Unknown argument: ${argv[i]}\n\n${USAGE}`);
    }
  }
  return args;
}
