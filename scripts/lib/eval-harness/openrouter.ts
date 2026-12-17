/**
 * The judge's and labelers' model calls: OpenAI-compatible chat endpoints
 * (OpenRouter by default, GLM's coding endpoint, Google's OpenAI-compatible
 * endpoint) over plain fetch (no SDK, so the scripts workspace needs no AI
 * dependency), or the local `claude` CLI in print mode for Claude models on a
 * machine signed in to Claude Code. Response caching is never requested:
 * repeated judgments must be fresh samples.
 */

import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';

export const ENDPOINT_KEY_NAMES = ['OPENROUTER_DEFAULT_API_KEY', 'OPENROUTER_BASE_URL', 'GLM_CODER_DEFAULT_API_KEY', 'GOOGLE_AI_DEFAULT_API_KEY'] as const;

export interface Endpoint {
  model: string;
  apiKey: string;
  baseUrl: string | undefined;
  transport: 'http' | 'claude-cli';
}

const PREFIXED: Record<string, { key: string; baseUrl: string }> = {
  glm: { key: 'GLM_CODER_DEFAULT_API_KEY', baseUrl: 'https://api.z.ai/api/coding/paas/v4' },
  google: { key: 'GOOGLE_AI_DEFAULT_API_KEY', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
};

/**
 * `glm:<model>` and `google:<model>` go to those providers' OpenAI-compatible
 * endpoints with their keys; `claude:<model>` runs the local claude CLI (its
 * own sign-in, no key); anything else is an OpenRouter model id. Null when the
 * chosen endpoint has no key.
 */
export function resolveEndpoint(spec: string, keys: Readonly<Record<string, string>>): Endpoint | null {
  const colon = spec.indexOf(':');
  const prefix = colon > 0 ? spec.slice(0, colon) : '';
  if (prefix === 'claude') return { model: spec.slice(colon + 1), apiKey: '', baseUrl: undefined, transport: 'claude-cli' };
  const prefixed = PREFIXED[prefix];
  if (prefixed) {
    const apiKey = keys[prefixed.key];
    return apiKey ? { model: spec.slice(colon + 1), apiKey, baseUrl: prefixed.baseUrl, transport: 'http' } : null;
  }
  const apiKey = keys.OPENROUTER_DEFAULT_API_KEY;
  return apiKey ? { model: spec, apiKey, baseUrl: keys.OPENROUTER_BASE_URL, transport: 'http' } : null;
}

/**
 * The keys a run uses: ambient environment first, then the --env-file on top.
 * The file must win: bun auto-loads the repo's own .env into process.env, so an
 * ambient key may be a stale one nobody chose for this run.
 */
export function mergeKeys(
  ambient: Readonly<Record<string, string | undefined>>,
  fromFile: Readonly<Record<string, string>>,
  names: readonly string[],
): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const k of names) {
    const v = ambient[k];
    if (v) keys[k] = v;
  }
  return { ...keys, ...fromFile };
}

/** The named keys from a .env body (quotes stripped); every other line is ignored. */
export function parseEnvKeys(body: string, names: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of body.split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m && names.includes(m[1])) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return env;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatOptions {
  apiKey: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
  /** Ask for a JSON object back (models that support it). */
  json?: boolean;
  fetchImpl?: typeof fetch;
  retries?: number;
}

export interface ChatResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

export async function chat(model: string, messages: ChatMessage[], options: ChatOptions): Promise<ChatResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `${options.baseUrl ?? 'https://openrouter.ai/api/v1'}/chat/completions`;
  const body = JSON.stringify({
    model,
    messages,
    temperature: options.temperature ?? 0,
    max_tokens: options.maxTokens ?? 1024,
    ...(options.json && { response_format: { type: 'json_object' } }),
  });
  let lastError: unknown;
  for (let attempt = 0; attempt <= (options.retries ?? 3); attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' },
        body,
      });
      if (res.status === 429 || res.status >= 500) throw new Error(`${url} ${res.status}: ${(await res.text()).slice(0, 200)}`);
      if (!res.ok) throw Object.assign(new Error(`${url} ${res.status}: ${(await res.text()).slice(0, 300)}`), { fatal: true });
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      return {
        text: json.choices?.[0]?.message?.content ?? '',
        inputTokens: json.usage?.prompt_tokens ?? 0,
        outputTokens: json.usage?.completion_tokens ?? 0,
      };
    } catch (error) {
      lastError = error;
      if ((error as { fatal?: boolean }).fatal) break;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Runs `claude` with these args and stdin; resolves with its stdout. */
export type CliRunner = (args: string[], stdin: string) => Promise<string>;

export interface CliChatOptions {
  runner?: CliRunner;
  retries?: number;
  backoffMs?: number;
}

const CLI_TIMEOUT_MS = 300_000;

/** The real runner: from the temp dir, so no project CLAUDE.md is picked up. */
const runClaude: CliRunner = (args, stdin) =>
  new Promise((done, fail) => {
    const child = spawn('claude', args, { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), CLI_TIMEOUT_MS);
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    child.stderr.on('data', (c: Buffer) => (err += c.toString()));
    child.on('error', fail);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (out.trim()) done(out);
      else fail(new Error(`claude exited ${code}: ${err.slice(0, 300)}`));
    });
    child.stdin.end(stdin);
  });

/**
 * One completion through `claude -p`: no tools, no settings, MCP servers or
 * saved session, so the model sees only the prompt (plus the CLI's own base
 * system prompt, replaced here by the caller's system message).
 */
export async function claudeCliChat(model: string, messages: ChatMessage[], options: CliChatOptions = {}): Promise<ChatResult> {
  const runner = options.runner ?? runClaude;
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const prompt = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n\n');
  const args = [
    '-p', '--model', model,
    '--tools', '',
    '--strict-mcp-config',
    '--setting-sources', '',
    '--no-session-persistence',
    '--output-format', 'json',
    '--system-prompt', system || 'Follow the instructions in the message exactly.',
  ];
  let lastError: unknown;
  for (let attempt = 0; attempt <= (options.retries ?? 3); attempt += 1) {
    try {
      const out = JSON.parse(await runner(args, prompt)) as {
        is_error?: boolean;
        result?: string;
        usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number };
      };
      if (out.is_error || typeof out.result !== 'string') throw new Error(`claude CLI error: ${String(out.result).slice(0, 300)}`);
      const u = out.usage ?? {};
      return {
        text: out.result,
        inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
        outputTokens: u.output_tokens ?? 0,
      };
    } catch (error) {
      lastError = error;
      if (attempt < (options.retries ?? 3)) await new Promise((r) => setTimeout(r, (options.backoffMs ?? 2000) * 2 ** attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** A completion on whichever transport the endpoint names. */
export function complete(
  endpoint: Endpoint,
  messages: ChatMessage[],
  options: Omit<ChatOptions, 'apiKey' | 'baseUrl'> & CliChatOptions = {},
): Promise<ChatResult> {
  if (endpoint.transport === 'claude-cli') return claudeCliChat(endpoint.model, messages, options);
  return chat(endpoint.model, messages, { ...options, apiKey: endpoint.apiKey, baseUrl: endpoint.baseUrl });
}

/** Run `tasks` with at most `limit` in flight; results keep input order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await task(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  return results;
}
