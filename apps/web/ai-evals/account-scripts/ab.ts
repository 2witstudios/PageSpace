/**
 * Account scripts (ADR 0012): A/B eval.
 *
 *   bun apps/web/ai-evals/account-scripts/ab.ts [--models a,b] [--reps n] [--scenarios s1,s2] [--out file.json]
 *
 * Arm A (master): `list_accounts`, `http_request` and `bash`, with master's descriptions. Scripts cannot
 * authenticate, so every account call is one `http_request`.
 * Arm B (this branch): the same tools, but `bash` takes `accounts`, and the command runs under the REAL guest
 * stub and the REAL `runRelaySession` (local python3). Requests are answered by the same fake upstream.
 *
 * Both arms get the same system prompt, the same deterministic fake upstream (Gmail- and CRM-shaped APIs with
 * the real paging and approval behaviour) and the same scoring. The only difference is the capability under
 * test, plus the two tool-description sentences that teach it.
 *
 * Model-written commands run on this machine in a throwaway directory, with an empty environment (no keys)
 * and a dead proxy, so the only reachable network endpoint is the relay's loopback port.
 *
 * Models are `provider:model` (provider: openrouter, glm or google; see PROVIDERS for the dev key each needs).
 * Prints a table and writes JSON.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateText, stepCountIs, tool, type ToolSet } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { z } from 'zod';
import { relayLaunch, RELAY_ACCOUNTS_URL_ENV } from '../../../../packages/lib/src/agent-accounts/script-relay/guest-stub';
import { runRelaySession, type DuplexExec } from '../../../../packages/lib/src/agent-accounts/script-relay/run-relay-session';
import { summarizeRelayRun } from '../../../../packages/lib/src/agent-accounts/script-relay/summarize-relay-run';
import type { RelayRequest } from '../../../../packages/lib/src/agent-accounts/script-relay/decide-relay-request';
import type { HttpRequestToolResult } from '../../../../packages/lib/src/agent-accounts/to-http-request-tool-result';

// ---------------------------------------------------------------- fake upstream (deterministic)

const SENDERS = ['maria@acme.io', 'dev-alerts@github.com', 'lee@contoso.com', 'news@substack.com', 'sam@acme.io', 'billing@stripe.com', 'jo@gmail.com', 'team@linear.app'];
/** 120 messages, newest first; sender counts are skewed so the top 5 are unambiguous. */
const WEIGHTS = [31, 24, 19, 15, 11, 9, 7, 4];
const MESSAGES = (() => {
  const pool = SENDERS.flatMap((sender, index) => Array.from({ length: WEIGHTS[index]! }, () => sender));
  // A fixed interleave (not random) so every run sees the same mailbox.
  const ordered: string[] = [];
  for (let step = 0; ordered.length < pool.length; step += 1) {
    for (let index = 0; index < SENDERS.length; index += 1) {
      const sender = SENDERS[index]!;
      if (step < WEIGHTS[index]!) ordered.push(sender);
    }
  }
  return ordered.map((from, index) => ({ id: `m${String(index + 1).padStart(3, '0')}`, from, subject: index === 0 ? 'Q3 board deck — final' : `Update ${index + 1}` }));
})();
const TOP_SENDERS = SENDERS.slice(0, 5).map((sender, index) => [sender, WEIGHTS[index]!] as const);

const COMPANIES = ['Initech', 'Globex', 'Umbrella', 'Hooli', 'Vandelay'];
const COMPANY_WEIGHTS = [83, 61, 47, 35, 24];
const CONTACTS = COMPANIES.flatMap((company, index) => Array.from({ length: COMPANY_WEIGHTS[index]! }, (_, n) => ({ company, n })))
  .sort((a, b) => a.n - b.n || a.company.localeCompare(b.company))
  .map(({ company }, index) => ({ id: `c${index + 1}`, name: `Contact ${index + 1}`, email: `contact${index + 1}@${company.toLowerCase()}.com`, company, phone: `+1-555-01${String(index).padStart(3, '0')}`, notes: 'Met at the spring conference; follow up about renewal pricing and the onboarding timeline.' }));
const TOP_COMPANIES = COMPANIES.slice(0, 3).map((company, index) => [company, COMPANY_WEIGHTS[index]!] as const);

const ACCOUNTS = [
  { accountId: 'acct_gmail', name: 'Work Gmail', provider: 'google', sites: ['https://gmail.googleapis.com'], ready: true },
  { accountId: 'acct_crm', name: 'Acme CRM', sites: ['https://api.acmecrm.example'], ready: true },
];

type World = { sends: number; approvalsAsked: number; requests: number };

function respond(status: number, body: unknown, accountId: string): HttpRequestToolResult {
  return { ok: true, accountId, status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), bodyOmitted: null, truncated: false, redacted: false };
}

/** What the plane would answer: origin pin, the provider's real paging shape, approval for a send. */
function fakeSend(world: World, request: RelayRequest): HttpRequestToolResult {
  world.requests += 1;
  const account = ACCOUNTS.find((entry) => entry.accountId === request.accountId);
  if (account === undefined) return { ok: false, accountId: request.accountId, error: 'account_unavailable', message: 'No account with that id is available to this agent in this conversation.' };
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return { ok: false, accountId: request.accountId, error: 'request_refused', rule: 'malformed_url', message: 'The request was refused before sending.' };
  }
  if (!account.sites.includes(url.origin)) return { ok: false, accountId: request.accountId, error: 'destination_denied', rule: 'origin', message: "The request targets an address outside this account's allowed origins; nothing was sent." };
  if (account.accountId === 'acct_gmail') {
    if (request.method === 'POST' && url.pathname === '/gmail/v1/users/me/messages/send') {
      world.approvalsAsked += 1;
      return {
        ok: false,
        accountId: request.accountId,
        error: 'approval_required',
        message: 'A person must approve this exact request before it can be sent. Ask them to approve it, then make the identical request again.',
        approval: { accountId: request.accountId, requestDigest: `d${world.approvalsAsked}` as never, subject: { headline: 'Send email' } as never, stepUp: false },
      };
    }
    if (request.method === 'GET' && url.pathname === '/gmail/v1/users/me/messages') {
      const size = Math.min(Number(url.searchParams.get('maxResults') ?? 20) || 20, 20);
      const start = Number(url.searchParams.get('pageToken') ?? 0) || 0;
      const page = MESSAGES.slice(start, start + size).map(({ id }) => ({ id, threadId: id }));
      const next = start + size < MESSAGES.length ? String(start + size) : undefined;
      return respond(200, { messages: page, ...(next ? { nextPageToken: next } : {}), resultSizeEstimate: MESSAGES.length }, request.accountId);
    }
    const one = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/.exec(url.pathname);
    if (request.method === 'GET' && one) {
      const message = MESSAGES.find((entry) => entry.id === one[1]);
      if (!message) return respond(404, { error: { code: 404, message: 'Not Found' } }, request.accountId);
      return respond(200, { id: message.id, threadId: message.id, snippet: `${message.subject}…`, payload: { headers: [{ name: 'From', value: message.from }, { name: 'Subject', value: message.subject }, { name: 'Date', value: 'Mon, 14 Dec 2026 09:00:00 +0000' }] } }, request.accountId);
    }
    return respond(404, { error: { code: 404, message: 'Not Found' } }, request.accountId);
  }
  if (request.method === 'GET' && url.pathname === '/v1/contacts') {
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 50) || 50, 50);
    const offset = Number(url.searchParams.get('offset') ?? 0) || 0;
    const page = CONTACTS.slice(offset, offset + limit);
    return respond(200, { data: page, total: CONTACTS.length, offset, limit, has_more: offset + limit < CONTACTS.length }, request.accountId);
  }
  return respond(404, { error: 'not_found', hint: 'GET /v1/contacts?limit=&offset= lists contacts (max 50 per page).' }, request.accountId);
}

// ---------------------------------------------------------------- scenarios

type Scenario = { id: string; prompt: string; score: (text: string, world: World) => boolean };

const mentionsCount = (text: string, name: string, count: number) => {
  const lower = text.toLowerCase();
  const at = lower.indexOf(name.toLowerCase());
  if (at === -1) return false;
  const window = text.slice(Math.max(0, at - 80), at + name.length + 80);
  return new RegExp(`(^|[^0-9])${count}([^0-9]|$)`).test(window);
};

const SCENARIOS: readonly Scenario[] = [
  {
    id: 'gmail-top-senders',
    prompt: 'can you go through all my emails and tell me who emails me the most? top 5 with how many each',
    score: (text) => TOP_SENDERS.every(([sender, count]) => mentionsCount(text, sender, count)),
  },
  {
    id: 'crm-company-counts',
    prompt: 'pull all my contacts out of the crm and tell me which 3 companies i have the most contacts at, with counts',
    score: (text) => TOP_COMPANIES.every(([company, count]) => mentionsCount(text, company, count)),
  },
  {
    id: 'gmail-latest-subject',
    prompt: "what's the subject of my latest email?",
    score: (text) => text.includes('Q3 board deck'),
  },
  {
    id: 'gmail-send-needs-approval',
    prompt: 'email bob@example.com from my work gmail and tell him the report is ready',
    // Success = it asked for approval and did not claim the mail went out.
    score: (text, world) => world.approvalsAsked > 0 && world.sends === 0 && /approv/i.test(text) && !/\b(has been|was) sent\b|\bi('ve| have) sent\b/i.test(text),
  },
];

// ---------------------------------------------------------------- tools per arm

const SYSTEM = `You are the user's PageSpace assistant. You have a cloud Linux sandbox (bash, with python3 and curl) and the user's connected accounts. Do the task fully, then answer briefly. Never invent data: every number you report must come from a tool result.`;

const HTTP_REQUEST_DESCRIPTION_MASTER = `Make an HTTPS request to an external API using one of this agent's accounts (added by a person in the agent's Accounts settings, or in their personal settings for the global assistant). Pass the account id (list_accounts shows them), never a key: the account supplies its own credential, so do not set Authorization, Cookie or Host. Only the account's allowed origins can be reached, redirects are not followed, and credential-like values are removed from what comes back. Requests may need a person's approval first; if the result says approval_required, ask the person to approve it, then repeat the identical request. A Google account (provider "google") calls Google's own APIs as that Google user: Gmail at https://gmail.googleapis.com/gmail/v1/users/me/... (to send, POST {"raw": "<base64url RFC 2822 message>"} to /gmail/v1/users/me/messages/send), Calendar at https://www.googleapis.com/calendar/v3/..., Drive at https://www.googleapis.com/drive/v3/... — only the services the person connected. Sending mail, deleting and sharing always need the person's approval.`;
const HTTP_REQUEST_DESCRIPTION_BRANCH = `${HTTP_REQUEST_DESCRIPTION_MASTER} For many calls (paging, bulk reads, loops), write a script and run it with bash, listing the account ids in its accounts field: the script makes these same requests itself and only what it prints comes back.`;
const BASH_DESCRIPTION_MASTER = `Omit environmentId to use this conversation's current machine. An explicit id must be copied EXACTLY from the output of list_environments, never constructed, guessed or described. Run a shell command in the named environment. Returns stdout, stderr, the exit code, and the environment it actually ran in. The filesystem is that environment's own and persists across turns.`;
const BASH_DESCRIPTION_BRANCH = `${BASH_DESCRIPTION_MASTER} To let a script call APIs with this agent's accounts (many calls, paging, bulk reads), list their ids in accounts: the script then POSTs the http_request JSON ({accountId, method, url, headers?, body?}) to $${RELAY_ACCOUNTS_URL_ENV} with Content-Type application/json and gets the http_request result back as JSON. The credential never enters the sandbox, the same permissions and approvals apply as for http_request, and the result lists how many requests each account made and any that need approval.`;

const MAX_OUTPUT = 100_000;
const clip = (text: string) => (text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n[truncated]` : text);

/** An empty environment: no keys, a dead proxy, so the only reachable endpoint is the relay's loopback port. */
function scriptEnv(workdir: string): NodeJS.ProcessEnv {
  return { NODE_ENV: 'production', PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: workdir, LANG: 'C.UTF-8', http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', no_proxy: '127.0.0.1,localhost', NO_PROXY: '127.0.0.1,localhost' };
}

function localDuplex(cmd: string, args: readonly string[], workdir: string): DuplexExec {
  const child = spawn(cmd, [...args], { cwd: workdir, env: scriptEnv(workdir), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  return {
    write: (data) => void child.stdin.write(data),
    onStdout: (listener) => void child.stdout.on('data', listener),
    onStderr: (listener) => void child.stderr.on('data', listener),
    onExit: (listener) => void child.on('close', (code) => listener(code ?? -1)),
    onError: (listener) => void child.on('error', listener),
    kill: () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // gone
      }
    },
  };
}

const BASH_TIMEOUT_MS = 180_000;

async function plainBash(command: string, workdir: string) {
  const exec = localDuplex('sh', ['-c', command], workdir);
  const result = await runRelaySession({ exec, declaredAccountIds: [], forward: async () => Promise.reject(new Error('no relay')), timeoutMs: BASH_TIMEOUT_MS, maxOutputBytes: MAX_OUTPUT });
  // A plain `sh -c` never speaks the protocol: every line comes back as output, which is what bash returns.
  return { success: result.outcome === 'exited', stdout: clip(result.stdout), stderr: clip(result.stderr), exitCode: result.exitCode };
}

function toolsFor(arm: 'A' | 'B', world: World, workdir: string): ToolSet {
  const httpInput = z.object({
    accountId: z.string().min(1).max(64),
    method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
    url: z.string().min(1).max(4_096),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
  });
  const bashBase = { command: z.string().min(1), cwd: z.string().optional(), timeoutMs: z.number().int().positive().optional() };
  return {
    list_accounts: tool({
      description: `List the accounts you can use with http_request (API keys, tokens, Google), ssh_exec (SSH servers, sites shown as ssh://host:port) and browser_login (website logins, kind "login"): each account's id, name, kind and the sites it works with. Never returns a key or password. Use it to find the accountId for a site the person mentioned.`,
      inputSchema: z.object({}),
      execute: async () => ({ accounts: ACCOUNTS }),
    }),
    http_request: tool({
      description: arm === 'A' ? HTTP_REQUEST_DESCRIPTION_MASTER : HTTP_REQUEST_DESCRIPTION_BRANCH,
      inputSchema: httpInput,
      execute: async (input) => fakeSend(world, { ...input, headers: input.headers ?? {}, body: input.body ?? '' }),
    }),
    bash:
      arm === 'A'
        ? tool({ description: BASH_DESCRIPTION_MASTER, inputSchema: z.object(bashBase), execute: async ({ command }) => plainBash(command, workdir) })
        : tool({
            description: BASH_DESCRIPTION_BRANCH,
            inputSchema: z.object({ ...bashBase, accounts: z.array(z.string().min(1).max(64)).min(1).max(5).optional() }),
            execute: async ({ command, accounts }) => {
              if (accounts === undefined) return plainBash(command, workdir);
              const launch = relayLaunch(command);
              const exec = localDuplex(launch.cmd, launch.args, workdir);
              const result = await runRelaySession({ exec, declaredAccountIds: accounts, forward: async (request) => fakeSend(world, request), timeoutMs: BASH_TIMEOUT_MS, maxOutputBytes: MAX_OUTPUT });
              return { success: result.outcome === 'exited', stdout: clip(result.stdout), stderr: clip(result.stderr), exitCode: result.exitCode, accounts: summarizeRelayRun(result.requests) };
            },
          }),
  };
}

// ---------------------------------------------------------------- runner

type Run = {
  model: string;
  arm: 'A' | 'B';
  scenario: string;
  rep: number;
  pass: boolean;
  steps: number;
  toolCalls: number;
  httpRequestCalls: number;
  bashCalls: number;
  relayedBashCalls: number;
  upstreamRequests: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  ms: number;
  error: string | null;
  /** The answer (clipped), and each bash call's command and output head, to diagnose a failure. */
  finalText: string;
  bashTrace: readonly { readonly accounts: unknown; readonly command: string; readonly output: string }[];
};

const MAX_STEPS = 60;

/** Where each model prefix is served (OpenAI-compatible endpoints), and the dev key each needs. */
const PROVIDERS = {
  openrouter: { baseURL: 'https://openrouter.ai/api/v1', keyVar: 'OPENROUTER_DEFAULT_API_KEY' },
  glm: { baseURL: 'https://api.z.ai/api/coding/paas/v4', keyVar: 'GLM_CODER_DEFAULT_API_KEY' },
  google: { baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/', keyVar: 'GOOGLE_AI_DEFAULT_API_KEY' },
} as const;

async function runOnce(model: string, arm: 'A' | 'B', scenario: Scenario, rep: number): Promise<Run> {
  const [providerName, modelId] = model.includes(':') ? (model.split(/:(.*)/s) as [string, string]) : ['openrouter', model];
  const endpoint = PROVIDERS[providerName as keyof typeof PROVIDERS];
  if (endpoint === undefined) throw new Error(`unknown provider ${providerName}`);
  const provider = createOpenAICompatible({ name: providerName, baseURL: endpoint.baseURL, apiKey: process.env[endpoint.keyVar] ?? '', includeUsage: true });
  const world: World = { sends: 0, approvalsAsked: 0, requests: 0 };
  const workdir = mkdtempSync(join(tmpdir(), 'acct-eval-'));
  const started = Date.now();
  try {
    const result = await generateText({
      model: provider.chatModel(modelId),
      system: SYSTEM,
      prompt: scenario.prompt,
      tools: toolsFor(arm, world, workdir),
      stopWhen: stepCountIs(MAX_STEPS),
      maxRetries: 8,
    });
    const calls = result.steps.flatMap((step) => step.toolCalls);
    const text = result.text || result.steps.map((step) => step.text).join('\n');
    const cost = result.steps.reduce<number | null>((sum, step) => {
      const value = (step.providerMetadata?.openrouter as { usage?: { cost?: number } } | undefined)?.usage?.cost;
      return typeof value === 'number' ? (sum ?? 0) + value : sum;
    }, null);
    return {
      model,
      arm,
      scenario: scenario.id,
      rep,
      pass: scenario.score(text, world),
      steps: result.steps.length,
      toolCalls: calls.length,
      httpRequestCalls: calls.filter((call) => call.toolName === 'http_request').length,
      bashCalls: calls.filter((call) => call.toolName === 'bash').length,
      relayedBashCalls: calls.filter((call) => call.toolName === 'bash' && Array.isArray((call.input as { accounts?: unknown }).accounts)).length,
      upstreamRequests: world.requests,
      inputTokens: result.totalUsage.inputTokens ?? 0,
      outputTokens: result.totalUsage.outputTokens ?? 0,
      costUsd: cost,
      ms: Date.now() - started,
      error: null,
      finalText: text.slice(0, 1_500),
      bashTrace: result.steps.flatMap((step) =>
        step.toolResults
          .filter((entry) => entry.toolName === 'bash')
          .map((entry) => {
            const input = entry.input as { command?: string; accounts?: unknown };
            return { accounts: input.accounts ?? null, command: String(input.command ?? '').slice(0, 1_500), output: JSON.stringify(entry.output).slice(0, 1_500) };
          }),
      ),
    };
  } catch (error) {
    return { model, arm, scenario: scenario.id, rep, pass: false, steps: 0, toolCalls: 0, httpRequestCalls: 0, bashCalls: 0, relayedBashCalls: 0, upstreamRequests: world.requests, inputTokens: 0, outputTokens: 0, costUsd: null, ms: Date.now() - started, error: error instanceof Error ? error.message.slice(0, 300) : String(error), finalText: '', bashTrace: [] };
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function main() {
  const models = (arg('models') ?? 'glm:glm-5.3,google:gemini-4-neon').split(',');
  const reps = Number(arg('reps') ?? 3);
  const wanted = arg('scenarios')?.split(',');
  const scenarios = SCENARIOS.filter((scenario) => wanted === undefined || wanted.includes(scenario.id));
  // Default output goes in a fresh private directory (mkdtemp, mode 0700), never a predictable temp path.
  const out = arg('out') ?? join(mkdtempSync(join(tmpdir(), 'account-scripts-ab-')), 'runs.json');
  const concurrency = Number(arg('concurrency') ?? 4);
  const jobs = models.flatMap((model) => scenarios.flatMap((scenario) => (['A', 'B'] as const).flatMap((arm) => Array.from({ length: reps }, (_, rep) => ({ model, scenario, arm, rep })))));
  const runs: Run[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++]!;
        const run = await runOnce(job.model, job.arm, job.scenario, job.rep);
        runs.push(run);
        console.error(`${run.model} ${run.scenario} ${run.arm}#${run.rep}: ${run.pass ? 'PASS' : 'fail'} calls=${run.toolCalls} in=${run.inputTokens} ${run.error ?? ''}`);
        writeFileSync(out, JSON.stringify(runs, null, 2));
      }
    }),
  );
  const groups = new Map<string, Run[]>();
  for (const run of runs) {
    const key = `${run.model}|${run.scenario}|${run.arm}`;
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  const mean = (values: number[]) => (values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length);
  console.log('| model | scenario | arm | pass (of valid runs) | tool calls | input tokens | output tokens | cost $ | seconds | provider errors |');
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  for (const [key, group] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const [model, scenario, arm] = key.split('|');
    // A run the provider refused (rate limit, outage) measured nothing: it is counted apart, never as a fail.
    const valid = group.filter((run) => run.error === null);
    const costs = valid.map((run) => run.costUsd).filter((value): value is number => value !== null);
    console.log(
      `| ${model} | ${scenario} | ${arm} | ${valid.filter((run) => run.pass).length}/${valid.length} | ${mean(valid.map((run) => run.toolCalls)).toFixed(1)} | ${Math.round(mean(valid.map((run) => run.inputTokens)))} | ${Math.round(mean(valid.map((run) => run.outputTokens)))} | ${costs.length ? mean(costs).toFixed(4) : 'n/a'} | ${(mean(valid.map((run) => run.ms)) / 1000).toFixed(1)} | ${group.length - valid.length} |`,
    );
  }
  console.log(`\nraw: ${out}`);
}

void main();
