/**
 * Callable tools: a script an agent wrote, registered with a name, a
 * description and an input schema, so that any permitted agent calls it like
 * a built-in tool instead of re-copying the script into a sandbox and running
 * it by hand.
 *
 * This module is the pure core: names, runtimes, code checks, the run plan and
 * the shape of a run's result. It does no I/O. Execution itself is NOT here and
 * never happens on the server: the web layer turns a {@link ToolRunPlan} into
 * the caller's own `writeFile` + `bash` calls, so every run passes the same
 * kill switch, command policy, quota, environment resolution, local-computer
 * approval and code-execution audit as a hand-typed `bash` call.
 *
 * Tool code is UNTRUSTED. It runs only inside a sandbox or a computer the
 * caller can already run code on, with the caller's own reach and nothing
 * more. What the server stores and runs is an immutable, versioned SNAPSHOT of
 * the source CODE page, so editing the page does not change what other people
 * run until someone allowed to manage the tool publishes a new version.
 */

import { RELAY_MAX_DECLARED_ACCOUNTS } from '../agent-accounts/script-relay/decide-relay-admission';

export const CALLABLE_TOOL_PREFIX = 'tool__';
export const CALLABLE_TOOL_NAME_MAX_LENGTH = 48;
/** Lower snake_case: starts with a letter, single underscores between words. */
export const CALLABLE_TOOL_NAME_PATTERN = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
export const CALLABLE_TOOL_DESCRIPTION_MAX_LENGTH = 1024;
export const MAX_TOOL_CODE_BYTES = 256 * 1024;
export const MAX_TOOL_INPUT_BYTES = 256 * 1024;
/** Most tools one turn loads, newest first, so a big drive cannot flood the tool set. */
export const MAX_CALLABLE_TOOLS_PER_TURN = 40;

const STDERR_TAIL_CHARS = 4000;
const STDOUT_TAIL_CHARS = 2000;
const SUCCESS_STDERR_TAIL_CHARS = 2000;

export type CallableToolRuntime = 'python' | 'node' | 'bash';
export const CALLABLE_TOOL_RUNTIMES: readonly CallableToolRuntime[] = ['python', 'node', 'bash'];

// Node scripts run as .js, not .mjs: Node detects ESM or CommonJS from the code itself (and
// honours an enclosing package.json "type"), so a script runs in the module format it was
// tested in, whether the page was titled .js or .mjs.
const RUNTIME_SPEC: Record<CallableToolRuntime, { ext: string; interpreter: string }> = {
  python: { ext: 'py', interpreter: 'python3 -u' },
  node: { ext: 'js', interpreter: 'node' },
  bash: { ext: 'sh', interpreter: 'bash' },
};

export type Validation = { valid: true } | { valid: false; error: string };

export function callableToolKey(name: string): string {
  return `${CALLABLE_TOOL_PREFIX}${name}`;
}

export function isCallableToolKey(key: string): boolean {
  return key.startsWith(CALLABLE_TOOL_PREFIX);
}

export function validateCallableToolName(name: unknown): Validation {
  if (typeof name !== 'string' || name.length === 0) {
    return { valid: false, error: 'Tool name is required' };
  }
  if (name.length > CALLABLE_TOOL_NAME_MAX_LENGTH) {
    return { valid: false, error: `Tool name must be at most ${CALLABLE_TOOL_NAME_MAX_LENGTH} characters` };
  }
  if (!CALLABLE_TOOL_NAME_PATTERN.test(name)) {
    return {
      valid: false,
      error: 'Tool name must be lower snake_case: a letter first, then letters, digits and single underscores (e.g. "dedupe_leads")',
    };
  }
  return { valid: true };
}

export function validateCallableToolDescription(description: unknown): Validation {
  if (typeof description !== 'string' || description.trim().length === 0) {
    return { valid: false, error: 'Description is required: say what the tool does and when to use it' };
  }
  if (description.length > CALLABLE_TOOL_DESCRIPTION_MAX_LENGTH) {
    return { valid: false, error: `Description must be at most ${CALLABLE_TOOL_DESCRIPTION_MAX_LENGTH} characters` };
  }
  return { valid: true };
}

/** The runtime a CODE page's title implies (`dedupe.py` → python), or null when it implies none. */
export function inferRuntime(title: string): CallableToolRuntime | null {
  const match = /\.([a-z0-9]+)$/i.exec(title.trim());
  switch (match?.[1]?.toLowerCase()) {
    case 'py':
      return 'python';
    case 'js':
    case 'mjs':
      return 'node';
    case 'sh':
    case 'bash':
      return 'bash';
    default:
      return null;
  }
}

const SECRET_PATTERNS: readonly { kind: string; pattern: RegExp }[] = [
  { kind: 'Anthropic API key', pattern: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { kind: 'OpenAI-style API key', pattern: /\bsk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{32,}/ },
  { kind: 'GitHub token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}|\bgithub_pat_[A-Za-z0-9_]{40,}/ },
  { kind: 'AWS access key id', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { kind: 'Slack token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { kind: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: 'Stripe secret key', pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}/ },
  { kind: 'private key', pattern: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/ },
];

/**
 * Credential shapes written literally into code. A tool's code is stored and
 * shown to everyone who can call it, so a key pasted into it is a key leaked
 * to the whole drive. A script that calls an API declares the connected account
 * and calls it through the account relay, which never hands it the key.
 */
export function findLiteralSecrets(code: string): string[] {
  return SECRET_PATTERNS.filter(({ pattern }) => pattern.test(code)).map(({ kind }) => kind);
}

export function validateToolCode(code: string): Validation {
  if (code.trim().length === 0) {
    return { valid: false, error: 'The source page is empty: write and test the script first' };
  }
  if (Buffer.byteLength(code, 'utf8') > MAX_TOOL_CODE_BYTES) {
    return { valid: false, error: `Tool code must be at most ${MAX_TOOL_CODE_BYTES / 1024} KB; keep big data in files, not in the script` };
  }
  const secrets = findLiteralSecrets(code);
  if (secrets.length > 0) {
    return {
      valid: false,
      error: `The code contains what looks like a literal ${secrets.join(', ')}. Everyone who can call this tool can read its code, so remove the secret. To call an API with a connected account, declare it in accounts and have the script POST to $PAGESPACE_ACCOUNTS_URL: the key never enters the script.`,
    };
  }
  return { valid: true };
}

/** A connected-account id a tool's script may call through the account relay (ADR 0012). */
const ACCOUNT_ID_MAX_LENGTH = 64;

/**
 * The accounts a tool declares: 1–5 distinct ids, exactly what `bash` accepts
 * as `accounts`. Declaring one grants nothing: each request the script makes
 * is authorized against the CALLER's own grants when it arrives.
 */
export function validateToolAccounts(accounts: readonly string[]): Validation {
  if (accounts.length === 0) {
    return { valid: false, error: 'accounts must list at least one account id; omit it (or pass null to clear) for a tool that calls none' };
  }
  if (accounts.length > RELAY_MAX_DECLARED_ACCOUNTS) {
    return { valid: false, error: `A tool can declare at most ${RELAY_MAX_DECLARED_ACCOUNTS} accounts` };
  }
  if (accounts.some((id) => id.length === 0 || id.length > ACCOUNT_ID_MAX_LENGTH)) {
    return { valid: false, error: 'Copy account ids exactly from list_accounts' };
  }
  if (new Set(accounts).size !== accounts.length) {
    return { valid: false, error: 'accounts lists the same id twice' };
  }
  return { valid: true };
}

export interface ToolRunPlanInput {
  name: string;
  version: number;
  runtime: CallableToolRuntime;
  code: string;
  args: Record<string, unknown>;
  /** Unique per call, so two concurrent calls never share an input file. */
  callId: string;
  /** The tool's id: a personal and a drive tool may share a name and version, never an id. */
  toolId: string;
}

export type ToolRunPlan =
  | { ok: true; files: { path: string; content: string }[]; command: string }
  | { ok: false; error: string };

const SAFE_TOKEN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Where the pinned code and this call's arguments go, and the one command that
 * runs them (from the environment root). The code lives under a per-TOOL-ID, per-VERSION directory, so a run never mixes
 * an old script with a new schema. The leading `: pagespace-tool name@vN;` is a
 * shell no-op that makes the code-execution audit row say which tool and
 * version ran.
 */
export function planToolRun(input: ToolRunPlanInput): ToolRunPlan {
  const { name, version, runtime, code, args, callId, toolId } = input;
  if (
    !CALLABLE_TOOL_NAME_PATTERN.test(name) || !Number.isInteger(version) || version < 1 ||
    !SAFE_TOKEN.test(callId) || !SAFE_TOKEN.test(toolId)
  ) {
    return { ok: false, error: 'Invalid tool run' };
  }
  const serialized = JSON.stringify(args);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_TOOL_INPUT_BYTES) {
    return { ok: false, error: `Tool input must be at most ${MAX_TOOL_INPUT_BYTES / 1024} KB; pass a file path instead of the data` };
  }
  const spec = RUNTIME_SPEC[runtime];
  // Name for a readable path, id so same-name tools (personal vs drive) never share files.
  const dir = `.pagespace/tools/${name}-${toolId}/v${version}`;
  // Per call, like the input: a concurrent call to the same version rewrites only its own copy,
  // never the file another call is running.
  const script = `${dir}/main-${callId}.${spec.ext}`;
  const inputFile = `${dir}/in-${callId}.json`;
  // Runs from the environment root, as a hand-typed bash call does, so a
  // relative path in the input means the same thing it would to the caller.
  const command =
    `: pagespace-tool ${name}@v${version}; ` +
    `PAGESPACE_TOOL_INPUT=${inputFile} ${spec.interpreter} ${script} < ${inputFile}; ` +
    `status=$?; rm -f ${inputFile} ${script}; exit $status`;
  return {
    ok: true,
    files: [
      { path: script, content: code },
      { path: inputFile, content: serialized },
    ],
    command,
  };
}

export interface ToolRunMeta {
  name: string;
  version: number;
  toolId: string;
  sourcePageId: string | null;
}

/** What the caller's `bash` returned: a run, or a refusal that never ran. */
export type ToolRunOutcome =
  | { success: true; stdout: string; stderr: string; exitCode: number; truncated: boolean; environment?: unknown; accounts?: unknown }
  | ({ success: false; error: string } & Record<string, unknown>);

export type CallableToolResult = Record<string, unknown> & { success: boolean; tool: string };

const tail = (text: string, max: number) => (text.length > max ? `…${text.slice(-max)}` : text);

function parseOutput(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/**
 * Turn the caller's `bash` result into the tool's result. Exit 0 is success
 * and stdout is the output (parsed when it is JSON). Anything else is a
 * failure that says which tool and version failed, shows the end of stderr,
 * and says how to fix it, because a script that failed once with the same
 * input will fail again. A refusal before the run (gate, quota, approval
 * needed) passes through untouched apart from the tool's name, so recovery
 * flows such as local-computer approval keep working.
 */
export function shapeToolRunResult(meta: ToolRunMeta, outcome: ToolRunOutcome): CallableToolResult {
  const tool = `${meta.name}@v${meta.version}`;
  if (!outcome.success) {
    const { success: _success, ...rest } = outcome;
    return { success: false, tool, ...rest };
  }
  const environment = outcome.environment !== undefined ? { environment: outcome.environment } : {};
  // A relayed run's request summary (ADR 0012): per-account counts and any approval still waiting on the person.
  const accounts = outcome.accounts !== undefined ? { accounts: outcome.accounts } : {};
  if (outcome.exitCode === 0) {
    const stderr = outcome.stderr.trim();
    return {
      success: true,
      tool,
      output: parseOutput(outcome.stdout),
      ...(stderr ? { stderr: tail(stderr, SUCCESS_STDERR_TAIL_CHARS) } : {}),
      ...(outcome.truncated ? { truncated: true } : {}),
      ...accounts,
      ...environment,
    };
  }
  const stdout = outcome.stdout.trim();
  return {
    success: false,
    tool,
    exitCode: outcome.exitCode,
    error: `${meta.name} v${meta.version} exited with code ${outcome.exitCode}`,
    stderr: tail(outcome.stderr.trim(), STDERR_TAIL_CHARS),
    ...(stdout ? { stdout: tail(stdout, STDOUT_TAIL_CHARS) } : {}),
    sourcePageId: meta.sourcePageId,
    fix:
      'The same input will fail the same way unless the cause was transient (network, rate limit). ' +
      (meta.sourcePageId !== null
        // Names the RUNNING version's page: after a rollback the tool's default source can be another one.
        ? `Read the source page (${meta.sourcePageId}), fix and test the script, then publish the fix with ` +
          `update_tool({ toolId: "${meta.toolId}", sourcePageId: "${meta.sourcePageId}", republish: true }).`
        : 'The source page was deleted: put the fixed, tested script on a new CODE page, then publish it with ' +
          `update_tool({ toolId: "${meta.toolId}", sourcePageId: "<the new page's id>" }).`),
    ...accounts,
    ...environment,
  };
}

/**
 * What reading a CODE page says when that page is the source of saved tools.
 * Agents reach for the script page first (it is in the page tree; the tool is
 * not), so the page itself is where they learn the script is already callable,
 * and that an edit to it only takes effect once republished.
 */
export function describeToolsBackedByPage(
  tools: readonly { id: string; name: string; currentVersion: number; enabled: boolean; shadowed?: boolean }[],
): {
  savedAsTools: { toolId: string; callAs: string; version: number; enabled: boolean; shadowed?: true }[];
  note: string;
} | null {
  if (tools.length === 0) return null;
  const savedAsTools = tools.map((t) => ({
    toolId: t.id, callAs: callableToolKey(t.name), version: t.currentVersion, enabled: t.enabled,
    ...(t.shadowed && { shadowed: true as const }),
  }));
  const callable = savedAsTools.filter((t) => t.enabled && !t.shadowed).map((t) => t.callAs);
  const shadowed = savedAsTools.filter((t) => t.enabled && t.shadowed).map((t) => t.callAs);
  const call = callable.length > 0
    ? `This script is saved as ${callable.join(', ')}: if your tools include it, call that tool with typed input instead of copying the script into a sandbox. ` +
      '(They do not when this agent cannot run code or its tool list leaves it out; then run the script yourself.) '
    : shadowed.length > 0
      ? `This script backs the drive tool ${shadowed.join(', ')}, but your own tool of the same name runs under that name instead, so calling it will not run this script. `
      : 'This script backs a saved tool that is disabled. ';
  return {
    savedAsTools,
    note: `${call}Editing this page does not change the tool until you publish the edit with update_tool({ toolId, republish: true }).`,
  };
}
