/**
 * Turn a replay case into a worker job: the conversation up to the failing
 * user message, the agent's configuration, the recorded tool results, and the
 * clock the original turn ran at. Pure.
 *
 * The agent's stored prompt, allowlist and model come from a snapshot of its
 * page (`pagespace pages read-details`); exposure mode, the sandbox switch and
 * the web-search toggle are not exposed there, so they are INFERRED from what
 * the original conversation actually used (any tool_search/execute_tool ⇒
 * search mode; any sandbox tool ⇒ sandbox on; any web_search ⇒ toggle on).
 * Inference is reported per job so a reader can see what was assumed.
 */
import type { Transcript, TranscriptMessage } from '../agent-quality-metrics/metrics';
import type { ReplayCase } from './cases';
import { splitAtTurn } from './turns';

/** Mirrors apps/web/src/lib/ai/evals/replay-surface.ts ReplayAgentConfig. */
export interface ReplayAgentConfig {
  surface: 'page' | 'imago';
  title: string;
  systemPrompt: string | null;
  enabledTools: string[] | null;
  toolExposureMode: 'upfront' | 'search';
  sandboxEnabled: boolean;
  webSearchEnabled: boolean;
  provider: string | null;
  model: string | null;
}

/** One agent page as `pagespace pages read-details --json` returns it. */
export interface AgentSnapshot {
  id: string;
  title: string | null;
  systemPrompt: string | null;
  enabledTools: string[] | null;
  aiProvider: string | null;
  aiModel: string | null;
}

/** Mirrors apps/web/ai-evals/harness/worker.ts WorkerJob. */
export interface WorkerJob {
  id: string;
  agent: ReplayAgentConfig;
  history: Array<{ id: string; role: TranscriptMessage['role']; parts: TranscriptMessage['parts'] }>;
  now: number;
  timezone: string | null;
  codeExecutionEnabled: boolean;
  /** The whole original conversation; the worker replays its tool results (hermetic-executor.ts). */
  recordedConversation: Array<{ parts: TranscriptMessage['parts'] }>;
  maxSteps: number;
  modelOverride?: { provider: string; model: string };
}

export interface JobOptions {
  runs: number;
  maxSteps: number;
  codeExecutionEnabled: boolean;
  modelOverride?: { provider: string; model: string };
}

const SANDBOX_TOOL = /^(bash|readFile|writeFile|editFile|spawn_shell|send_shell|read_shell|kill_shell|git_|gh_)/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function toolNamesUsed(messages: readonly TranscriptMessage[]): Set<string> {
  const names = new Set<string>();
  for (const m of messages) {
    for (const p of m.parts) {
      if (!p.type.startsWith('tool-')) continue;
      const name = p.toolName ?? p.type.slice('tool-'.length);
      names.add(name);
      if (name === 'execute_tool' && isRecord(p.input) && typeof p.input.tool_name === 'string') names.add(p.input.tool_name);
    }
  }
  return names;
}

export function inferAgentConfig(transcript: Transcript, snapshot: AgentSnapshot | undefined): ReplayAgentConfig {
  const used = toolNamesUsed(transcript.messages);
  const enabledTools = snapshot ? snapshot.enabledTools : transcript.enabledTools.length > 0 ? transcript.enabledTools : null;
  const model = snapshot ? snapshot.aiModel : transcript.model;
  return {
    // A transcript saved before every chat was on a page says 'global'.
    surface: transcript.source === 'global' ? 'imago' : 'page',
    title: snapshot?.title ?? transcript.agentTitle,
    systemPrompt: snapshot?.systemPrompt ?? null,
    // An empty stored allowlist means "unconfigured" in the audit dump, not "no tools".
    enabledTools: enabledTools && enabledTools.length > 0 ? enabledTools : null,
    toolExposureMode: used.has('tool_search') || used.has('execute_tool') ? 'search' : 'upfront',
    sandboxEnabled: [...used].some((n) => SANDBOX_TOOL.test(n)),
    webSearchEnabled: used.has('web_search'),
    provider: snapshot ? snapshot.aiProvider : null,
    model: model && model !== 'default' && model !== 'unknown' ? model : null,
  };
}

/**
 * The agent's own stored model, pinned so every variant replays the SAME
 * model: left to each ref's resolver, a catalog change between refs would
 * swap the model and confound the comparison. An agent on the platform
 * default (no stored provider) is left to the ref.
 */
export function pinnedModel(agent: ReplayAgentConfig): { provider: string; model: string } | undefined {
  return agent.provider && agent.provider !== 'default' && agent.model ? { provider: agent.provider, model: agent.model } : undefined;
}

/** The provider a job will run on, for filtering a run to the keys at hand. */
export const jobProvider = (job: WorkerJob): string | null => job.modelOverride?.provider ?? job.agent.provider;

export function buildJobs(
  replayCase: ReplayCase,
  transcript: Transcript,
  snapshot: AgentSnapshot | undefined,
  options: JobOptions,
): WorkerJob[] {
  const { prefix } = splitAtTurn(transcript.messages, replayCase.turn);
  const last = prefix.at(-1);
  const now = last?.createdAt ? Date.parse(last.createdAt) : Date.parse(transcript.updatedAt ?? '') || 0;
  const base: Omit<WorkerJob, 'id'> = {
    agent: inferAgentConfig(transcript, snapshot),
    history: prefix.map((m) => ({ id: m.id, role: m.role, parts: m.parts })),
    now,
    timezone: 'UTC',
    codeExecutionEnabled: options.codeExecutionEnabled,
    // Everything the original conversation recorded — including later turns,
    // so a replay that reaches the right answer sooner still gets real data.
    recordedConversation: transcript.messages.map((m) => ({ parts: m.parts })),
    maxSteps: options.maxSteps,
  };
  const model = options.modelOverride ?? pinnedModel(base.agent);
  if (model) base.modelOverride = model;
  return Array.from({ length: options.runs }, (_, run) => ({ ...base, id: `${replayCase.id}::${run}` }));
}

export const parseJobId = (id: string): { caseId: string; run: number } => {
  const at = id.lastIndexOf('::');
  return { caseId: id.slice(0, at), run: Number(id.slice(at + 2)) };
};

export interface VariantSpec {
  name: string;
  ref: string;
  env: Record<string, string>;
}

/** `name=ref[,KEY=VALUE...]` — a git ref plus build-config env for its worker. */
export function parseVariant(spec: string): VariantSpec {
  const eq = spec.indexOf('=');
  if (eq <= 0) throw new Error(`Variant "${spec}" must look like name=ref[,KEY=VALUE...]`);
  const name = spec.slice(0, eq);
  const [ref, ...pairs] = spec.slice(eq + 1).split(',');
  if (!ref) throw new Error(`Variant "${spec}" has no ref`);
  const env: Record<string, string> = {};
  for (const pair of pairs) {
    const i = pair.indexOf('=');
    if (i <= 0) throw new Error(`Variant "${spec}": "${pair}" must be KEY=VALUE`);
    env[pair.slice(0, i)] = pair.slice(i + 1);
  }
  return { name, ref, env };
}

/** The jobs with no line yet in a results.jsonl body: what a resumed run still has to do. */
export function pendingJobs<T extends { id: string }>(jobs: readonly T[], resultsJsonl: string): T[] {
  const done = new Set(resultsJsonl.split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { id: string }).id));
  return jobs.filter((j) => !done.has(j.id));
}
