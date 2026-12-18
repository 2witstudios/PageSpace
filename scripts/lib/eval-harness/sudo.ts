/**
 * Parse a `.sudo` eval file — riteway's `riteway ai` format, plus two
 * optional PageSpace blocks. Deterministic: riteway asks an LLM to extract the
 * prompt and assertions; this reads them, so a typo fails loudly instead of
 * being "interpreted".
 *
 *   import 'skill:sandbox-environment'        # the skill(s) this scenario covers
 *   import 'apps/web/ai-evals/x/spec.mdc'     # riteway context file (shown to the judge)
 *
 *   agent = """                               # optional; defaults in DEFAULT_SCENARIO_AGENT
 *   surface: page
 *   toolExposureMode: search
 *   sandboxEnabled: true
 *   enabledTools: bash, readFile, read_page
 *   model: glm:glm-5.3                        # provider:model, as stored on an agent
 *   systemPrompt: You are the release manager.
 *   maxSteps: 6                               # optional; this file's step cap, over --max-steps
 *   """
 *
 *   fixtures = """                            # optional recorded tool results
 *   read_page {"pageId":"p1"} => {"content":"# Plan"}
 *   """
 *
 *   userPrompt = """
 *   What the user says this turn.
 *   """
 *
 *   - Given <condition>, should <observable behaviour>
 */

export interface ScenarioAgent {
  surface: 'page' | 'global';
  toolExposureMode: 'upfront' | 'search';
  sandboxEnabled: boolean;
  webSearchEnabled: boolean;
  enabledTools: string[] | null;
  systemPrompt: string | null;
  /** As stored on an agent; null = the ref's platform default. */
  provider: string | null;
  model: string | null;
}

export interface ScenarioFixture {
  toolName: string;
  input: unknown;
  output: unknown;
}

export interface SudoScenario {
  skills: string[];
  contextImports: string[];
  agent: ScenarioAgent;
  /** The file's own step cap (agent block `maxSteps:`); every run of it uses this, over --max-steps. */
  maxSteps: number | null;
  fixtures: ScenarioFixture[];
  userPrompt: string;
  assertions: string[];
}

export const DEFAULT_SCENARIO_AGENT: ScenarioAgent = {
  surface: 'page',
  toolExposureMode: 'search',
  sandboxEnabled: false,
  webSearchEnabled: false,
  enabledTools: null,
  systemPrompt: null,
  provider: null,
  model: null,
};

export class SudoParseError extends Error {
  constructor(file: string, message: string) {
    super(`${file}: ${message}`);
    this.name = 'SudoParseError';
  }
}

function block(source: string, name: string): string | null {
  const match = new RegExp(`^${name}\\s*=\\s*"""\\n?([\\s\\S]*?)\\n?"""`, 'm').exec(source);
  return match ? match[1].trim() : null;
}

const bool = (file: string, key: string, value: string): boolean => {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new SudoParseError(file, `agent.${key} must be true or false, got "${value}"`);
};

function parseAgent(file: string, text: string | null): { agent: ScenarioAgent; maxSteps: number | null } {
  const agent: ScenarioAgent = { ...DEFAULT_SCENARIO_AGENT };
  let maxSteps: number | null = null;
  if (!text) return { agent, maxSteps };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const i = line.indexOf(':');
    if (i <= 0) throw new SudoParseError(file, `agent line "${line}" must be key: value`);
    const key = line.slice(0, i).trim();
    const value = line.slice(i + 1).trim();
    switch (key) {
      case 'surface':
        if (value !== 'page' && value !== 'global') throw new SudoParseError(file, 'agent.surface must be page or global');
        agent.surface = value;
        break;
      case 'toolExposureMode':
        if (value !== 'upfront' && value !== 'search') throw new SudoParseError(file, 'agent.toolExposureMode must be upfront or search');
        agent.toolExposureMode = value;
        break;
      case 'sandboxEnabled':
        agent.sandboxEnabled = bool(file, key, value);
        break;
      case 'webSearchEnabled':
        agent.webSearchEnabled = bool(file, key, value);
        break;
      case 'enabledTools':
        agent.enabledTools = value.split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case 'systemPrompt':
        agent.systemPrompt = value;
        break;
      case 'model': {
        const colon = value.indexOf(':');
        if (colon <= 0) throw new SudoParseError(file, 'agent.model must be provider:model, e.g. glm:glm-5.3 or openai:openai/gpt-5.3-codex');
        agent.provider = value.slice(0, colon);
        agent.model = value.slice(colon + 1);
        break;
      }
      case 'maxSteps': {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) throw new SudoParseError(file, 'agent.maxSteps must be a positive integer');
        maxSteps = n;
        break;
      }
      default:
        throw new SudoParseError(file, `unknown agent key "${key}"`);
    }
  }
  return { agent, maxSteps };
}

function parseFixtures(file: string, text: string | null): ScenarioFixture[] {
  if (!text) return [];
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const arrow = line.indexOf(' => ');
      const space = line.indexOf(' ');
      if (arrow < 0 || space <= 0 || space > arrow) throw new SudoParseError(file, `fixture "${line}" must be: tool_name {input json} => {output json}`);
      try {
        return {
          toolName: line.slice(0, space),
          input: JSON.parse(line.slice(space + 1, arrow)),
          output: JSON.parse(line.slice(arrow + 4)),
        };
      } catch (error) {
        throw new SudoParseError(file, `fixture "${line}": ${error instanceof Error ? error.message : error}`);
      }
    });
}

export function parseSudo(file: string, source: string): SudoScenario {
  const imports = [...source.matchAll(/^import\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  const userPrompt = block(source, 'userPrompt');
  if (!userPrompt) throw new SudoParseError(file, 'missing userPrompt = """..."""');
  // Assertions are the bullet lines OUTSIDE the triple-quoted blocks.
  const outside = source.replace(/"""[\s\S]*?"""/g, '');
  const assertions = [...outside.matchAll(/^\s*-\s+(Given .+)$/gim)].map((m) => m[1].trim());
  if (assertions.length === 0) throw new SudoParseError(file, 'no "- Given X, should Y" assertions');
  const { agent, maxSteps } = parseAgent(file, block(source, 'agent'));
  return {
    skills: imports.filter((i) => i.startsWith('skill:')).map((i) => i.slice('skill:'.length)),
    contextImports: imports.filter((i) => !i.startsWith('skill:')),
    agent,
    maxSteps,
    fixtures: parseFixtures(file, block(source, 'fixtures')),
    userPrompt,
    assertions,
  };
}

/** Mirrors apps/web/ai-evals/harness/worker.ts WorkerJob (see replay-jobs.ts). */
export interface ScenarioJob {
  id: string;
  agent: ScenarioAgent & { title: string; preloadSkills?: string[] };
  history: Array<{ id: string; role: 'user'; parts: Array<{ type: 'text'; text: string }> }>;
  now: number;
  timezone: string;
  codeExecutionEnabled: boolean;
  recordedConversation: Array<{ parts: Array<{ type: string; toolName: string; input: unknown; output: unknown; state: 'output-available' }> }>;
  maxSteps: number;
  /** Pins the model for every run (the --model flag); otherwise the scenario's, else the ref's default. */
  modelOverride?: { provider: string; model: string };
  /** Scenario fixtures: partial-argument matching, and no fixture means a tool error, not a fake success. */
  executor: 'fixtures';
}

/** One worker job per run: the user prompt as a fresh conversation, fixtures as recorded results. */
export function scenarioJobs(
  file: string,
  scenario: SudoScenario,
  options: { runs: number; maxSteps: number; now: number; modelOverride?: { provider: string; model: string }; preloadSkills?: string[] },
): ScenarioJob[] {
  const recorded = scenario.fixtures.map((f) => ({
    type: `tool-${f.toolName}`,
    toolName: f.toolName,
    input: f.input,
    output: f.output,
    state: 'output-available' as const,
  }));
  return Array.from({ length: options.runs }, (_, run) => ({
    id: `${file}::${run}`,
    agent: {
      ...scenario.agent,
      title: scenario.skills.length > 0 ? `Eval: ${scenario.skills.join(', ')}` : 'Eval',
      ...(options.preloadSkills?.length && { preloadSkills: options.preloadSkills }),
    },
    history: [{ id: `user-${run}`, role: 'user' as const, parts: [{ type: 'text' as const, text: scenario.userPrompt }] }],
    now: options.now,
    timezone: 'UTC',
    codeExecutionEnabled: true,
    recordedConversation: recorded.length > 0 ? [{ parts: recorded }] : [],
    maxSteps: scenario.maxSteps ?? options.maxSteps,
    executor: 'fixtures' as const,
    ...(options.modelOverride && { modelOverride: options.modelOverride }),
  }));
}

const isBareSuccess = (output: unknown): boolean =>
  typeof output === 'object' &&
  output !== null &&
  !Array.isArray(output) &&
  Object.keys(output).length === 1 &&
  (output as Record<string, unknown>).success === true;

/**
 * Fixtures whose whole result is `{"success":true}`. No real tool answers that way, and a
 * model that sees one learns nothing about what the call did, so a scenario built on them
 * tests the fixture, not the skill. Labels read `tool_name {input json}`.
 */
export function bareSuccessFixtures(scenario: Pick<SudoScenario, 'fixtures'>): string[] {
  return scenario.fixtures
    .filter((f) => isBareSuccess(f.output))
    .map((f) => `${f.toolName} ${JSON.stringify(f.input)}`);
}

/** What every sandbox git/gh tool returns on success (`runGitInSandbox`), local and remote alike. */
const GIT_ENVELOPE_KEYS = ['exitCode', 'stderr', 'stdout', 'success', 'truncated'];
const GIT_TOOL = /^(git|gh)_/;

/**
 * Successful `git_*`/`gh_*` fixtures whose result is not exactly that envelope: an invented
 * `{output}` or `{sha, url}` shape teaches the model fields the real tool never sends.
 * Refusals (`success: false`) are left alone; they have their own shapes.
 */
export function offEnvelopeGitFixtures(scenario: Pick<SudoScenario, 'fixtures'>): string[] {
  return scenario.fixtures
    .filter((f) => {
      if (!GIT_TOOL.test(f.toolName)) return false;
      if (typeof f.output !== 'object' || f.output === null || Array.isArray(f.output)) return true;
      const out = f.output as Record<string, unknown>;
      if (out.success === false) return false;
      return Object.keys(out).sort().join() !== GIT_ENVELOPE_KEYS.join();
    })
    .map((f) => `${f.toolName} ${JSON.stringify(f.input)}`);
}
