#!/usr/bin/env bun
/**
 * A/B eval: do callable tools help agents reuse scripts?
 *
 *   cd apps/web && bun ai-evals/callable-tools/ab-eval.ts --models gemini-4-neon,glm-5.3 --n 5 --out <dir>
 *
 * Arm A = master: a reusable script is a CODE page plus written steps (the
 * build-what-you-lack advice), registered as a skill the agent can load.
 * Arm B = this branch: the same, plus create_tool/update_tool/list_tools and
 * saved scripts exposed as tool__<name>.
 *
 * Both arms use the REAL tool_search / execute_tool / exposure split (search
 * mode, as the Global Assistant runs), the real self-extension prompt line, and
 * in arm B the real create_tool / list_tools / update_tool factory and the real
 * callable-tool runner (`buildCallableToolSet`). Page tools are simulated in
 * memory. `bash` really runs, in a fresh directory per conversation, under
 * macOS sandbox-exec: no network, writes confined to that directory. A new
 * conversation gets a fresh directory, as the cloud sandbox resets.
 *
 * Needs GOOGLE_AI_DEFAULT_API_KEY and/or GLM_CODER_DEFAULT_API_KEY (repo .env).
 */
import { generateText, stepCountIs, tool, type Tool, type ToolSet } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { z } from 'zod';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { applyToolExposureMode, ALWAYS_UPFRONT_TOOLS } from '../../src/lib/ai/tools/tool-exposure';
import { buildSelfExtensionPrompt } from '../../src/lib/ai/core/self-extension-prompt';
import {
  createCallableToolManagementTools,
  type CallableToolRecord,
  type CallableToolStore,
  type CallableToolVersionRecord,
  type NewCallableToolVersion,
} from '../../src/lib/ai/tools/callable-tool-tools';
import { buildCallableToolSet, type LoadedCallableTool } from '../../src/lib/ai/core/callable-tool-surface';
import { SCENARIOS, type Scenario, type SeedPage } from './scenarios';
import { sandboxExec, wsPath } from './sandbox';
import { describeToolsBackedByPage } from '@pagespace/lib/callable-tools/callable-tool-core';

// ── config ────────────────────────────────────────────────────────────────
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
const MODELS = (args.get('models') ?? 'gemini-4-neon,glm-5.3').split(',');
const N = Number(args.get('n') ?? 5);
const ONLY = args.get('scenarios')?.split(',');
const ARMS = (args.get('arms') ?? 'A,B').split(',') as ('A' | 'B')[];
// No --out: a fresh private directory (mkdtemp), never a predictable path in the shared temp dir.
const OUT = resolve(args.get('out') ?? mkdtempSync(join(tmpdir(), 'callable-tools-eval-')));
const MAX_STEPS = 24;

function loadEnv() {
  const envPath = resolve(__dirname, '../../../../.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, '');
  }
}
loadEnv();

function model(name: string) {
  if (name.startsWith('gemini')) {
    return createOpenAICompatible({
      name: 'google', apiKey: process.env.GOOGLE_AI_DEFAULT_API_KEY,
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    })(name);
  }
  return createOpenAICompatible({
    name: 'glm', apiKey: process.env.GLM_CODER_DEFAULT_API_KEY, baseURL: 'https://api.z.ai/api/coding/paas/v4',
  })(name);
}

// ── world: pages, commands, callable tools (persist across a scenario's phases) ──
interface Page { id: string; title: string; type: string; parentId: string | null; content: string }
interface World {
  pages: Map<string, Page>;
  commands: { trigger: string; description: string; entryPageId: string }[];
  tools: Map<string, CallableToolRecord>;
  versions: Map<string, (CallableToolVersionRecord & { publishedById: string })[]>;
  nextId: number;
}

const DRIVE_ID = 'drv_ops';
const USER_ID = 'usr_eval';

function newWorld(seed: SeedPage[]): World {
  const world: World = { pages: new Map(), commands: [], tools: new Map(), versions: new Map(), nextId: 1 };
  for (const p of seed) world.pages.set(p.id, { ...p });
  return world;
}

function storeFor(world: World): CallableToolStore {
  const pushVersion = (toolId: string, version: number, v: NewCallableToolVersion) => {
    const list = world.versions.get(toolId) ?? [];
    list.push({ ...v, version, createdAt: new Date() });
    world.versions.set(toolId, list);
  };
  return {
    findTool: async (id) => world.tools.get(id) ?? null,
    nameTaken: async (scope, name) => [...world.tools.values()].some((t) => t.name === name && t.userId === scope.userId && t.driveId === scope.driveId),
    createTool: async (input, version) => {
      const id = `tl_${world.nextId++}`;
      const rec: CallableToolRecord = {
        id, userId: input.userId, driveId: input.driveId, name: input.name, description: input.description,
        sourcePageId: input.sourcePageId, environmentId: input.environmentId, timeoutMs: input.timeoutMs, accounts: input.accounts,
        currentVersion: 1, enabled: true, runCount: 0, failureCount: 0, lastRunAt: null, lastError: null,
      };
      world.tools.set(id, rec);
      pushVersion(id, 1, version);
      return rec;
    },
    publishVersion: async (toolId, version, patch, basedOn) => {
      if ((world.tools.get(toolId) as CallableToolRecord).currentVersion !== basedOn) {
        throw new Error('This tool changed while you were publishing; check list_tools and try again');
      }
      const next = Math.max(0, ...(world.versions.get(toolId) ?? []).map((v) => v.version)) + 1;
      pushVersion(toolId, next, version);
      const rec = { ...(world.tools.get(toolId) as CallableToolRecord), ...patch, currentVersion: next };
      world.tools.set(toolId, rec);
      return { tool: rec, version: next };
    },
    updateTool: async (id, patch) => {
      const rec = { ...(world.tools.get(id) as CallableToolRecord), ...patch };
      world.tools.set(id, rec);
      return rec;
    },
    deleteTool: async (id) => { world.tools.delete(id); world.versions.delete(id); },
    findVersion: async (toolId, version) => (world.versions.get(toolId) ?? []).find((v) => v.version === version) ?? null,
    listVersions: async (toolId) => world.versions.get(toolId) ?? [],
    listTools: async () => [...world.tools.values()],
    loadSourcePage: async (pageId) => {
      const p = world.pages.get(pageId);
      return p ? { id: p.id, driveId: DRIVE_ID, title: p.title, type: p.type, content: p.content, isTrashed: false } : null;
    },
  };
}

function loadedTools(world: World): LoadedCallableTool[] {
  return [...world.tools.values()].filter((t) => t.enabled).map((t) => {
    const v = (world.versions.get(t.id) ?? []).find((x) => x.version === t.currentVersion) as CallableToolVersionRecord;
    return {
      id: t.id, name: t.name, description: t.description, sourcePageId: t.sourcePageId, environmentId: t.environmentId,
      timeoutMs: t.timeoutMs, accounts: t.accounts, version: v.version, runtime: v.runtime, code: v.code, inputSchema: v.inputSchema,
    };
  });
}

// The sandbox (real bash under sandbox-exec, workspace-confined paths) lives in ./sandbox.

// ── tools ──
interface Counters { calls: Record<string, number>; errors: number; trace: string[] }

/** Saves are scored from the trace, so their inputs are kept whole (a long description must not hide `republish`). */
const SAVE_TOOLS = new Set(['create_tool', 'update_tool', 'create_command']);
const inputTraceLimit = (name: string) => (SAVE_TOOLS.has(name) ? 4000 : 160);

const totalCalls = (counters: Counters) => Object.values(counters.calls).reduce((sum, n) => sum + n, 0);

/**
 * execute_tool delegates to the wrapped target, which counts itself. A call it refuses BEFORE
 * dispatch (unknown tool, bad parameters) reaches no target, so it is counted here, once.
 */
function wrapDispatcher(t: Tool, counters: Counters): Tool {
  const exec = t.execute as (i: unknown, o: unknown) => Promise<unknown>;
  return {
    ...t,
    execute: async (input: unknown, options: unknown) => {
      const before = totalCalls(counters);
      const record = (outcome: string) => {
        counters.calls.execute_tool = (counters.calls.execute_tool ?? 0) + 1;
        counters.errors++;
        counters.trace.push(`execute_tool(${JSON.stringify(input).slice(0, 160)}) ${outcome.slice(0, 160)}`);
      };
      try {
        const out = await exec(input, options);
        const o = typeof out === 'object' && out !== null ? (out as { success?: boolean }) : null;
        if (totalCalls(counters) === before && o !== null && (o.success === false || 'error' in o)) record(`-> ${JSON.stringify(out)}`);
        return out;
      } catch (e) {
        if (totalCalls(counters) === before) record(`!! ${(e as Error).message}`);
        throw e;
      }
    },
  } as Tool;
}

function wrap(name: string, t: Tool, counters: Counters): Tool {
  const exec = t.execute as (i: unknown, o: unknown) => Promise<unknown>;
  return {
    ...t,
    execute: async (input: unknown, options: unknown) => {
      counters.calls[name] = (counters.calls[name] ?? 0) + 1;
      try {
        const out = await exec(input, options);
        // A refusal, an error envelope, or a script that exited nonzero: the same failure counts once
        // whether it ran through bash (success: true, exitCode 1) or a saved tool (success: false).
        const o = typeof out === 'object' && out !== null ? (out as { success?: boolean; exitCode?: unknown }) : null;
        const failed = o !== null && (o.success === false || 'error' in o || (typeof o.exitCode === 'number' && o.exitCode !== 0));
        if (failed) counters.errors++;
        counters.trace.push(`${name}(${JSON.stringify(input).slice(0, inputTraceLimit(name))}) -> ${JSON.stringify(out).slice(0, 160)}`);
        return out;
      } catch (e) {
        counters.errors++;
        counters.trace.push(`${name}(${JSON.stringify(input).slice(0, 160)}) !! ${(e as Error).message.slice(0, 160)}`);
        throw e;
      }
    },
  } as Tool;
}

function buildTools(world: World, ws: string, arm: 'A' | 'B', counters: Counters): ToolSet {
  const pageList = () => [...world.pages.values()].map((p) => ({ id: p.id, title: p.title, type: p.type, parentId: p.parentId }));
  const base: ToolSet = {
    list_pages: tool({
      description: 'List the pages in a drive as a tree (id, title, type, parentId).',
      inputSchema: z.object({ driveId: z.string().optional() }),
      execute: async () => ({ success: true, driveId: DRIVE_ID, pages: pageList() }),
    }),
    read_page: tool({
      description: 'Read a page\'s content by id.',
      inputSchema: z.object({ pageId: z.string() }),
      execute: async ({ pageId }) => {
        const p = world.pages.get(pageId);
        if (!p) return { success: false, error: 'Page not found' };
        // Mirrors production read_page: a CODE page that backs a saved tool says so.
        const saved = p.type === 'CODE'
          ? describeToolsBackedByPage([...world.tools.values()].filter((t) => t.sourcePageId === p.id))
          : null;
        return {
          success: true, id: p.id, title: p.title, type: p.type, content: p.content,
          ...(saved && { savedAsTools: saved.savedAsTools, savedToolNote: saved.note, nextSteps: [saved.note] }),
        };
      },
    }),
    create_page: tool({
      description: 'Create a page (DOCUMENT, FOLDER, CODE, ...) in the drive. CODE pages hold source code; give the title its file extension.',
      inputSchema: z.object({ title: z.string(), type: z.enum(['DOCUMENT', 'FOLDER', 'CODE', 'SHEET']), parentId: z.string().optional(), content: z.string().optional(), driveId: z.string().optional() }),
      execute: async ({ title, type, parentId, content }) => {
        const id = `pg_${world.nextId++}`;
        world.pages.set(id, { id, title, type, parentId: parentId ?? null, content: content ?? '' });
        return { success: true, id, title, type };
      },
    }),
    replace_lines: tool({
      description: 'Replace the whole content of a page (pass the full new content).',
      inputSchema: z.object({ pageId: z.string(), content: z.string() }),
      execute: async ({ pageId, content }) => {
        const p = world.pages.get(pageId);
        if (!p) return { success: false, error: 'Page not found' };
        p.content = content;
        return { success: true, pageId };
      },
    }),
    copy_content: tool({
      description: 'Copy content you already have from one place to another WITHOUT retyping it: a page into a sandbox file, or a sandbox file into a page.',
      inputSchema: z.object({
        from: z.object({ kind: z.enum(['page', 'file']), pageId: z.string().optional(), path: z.string().optional() }),
        to: z.object({ kind: z.enum(['page', 'file']), pageId: z.string().optional(), path: z.string().optional(), mode: z.enum(['replace', 'append']).optional() }),
      }),
      execute: async ({ from, to }) => {
        let text: string;
        if (from.kind === 'page') {
          const p = world.pages.get(from.pageId ?? '');
          if (!p) return { success: false, error: 'Source page not found' };
          text = p.content;
        } else {
          const abs = wsPath(ws, from.path ?? '');
          if (!existsSync(abs)) return { success: false, error: 'Source file not found' };
          text = readFileSync(abs, 'utf8');
        }
        if (to.kind === 'file') {
          const abs = wsPath(ws, to.path ?? '');
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, text);
          return { success: true, path: to.path, bytesCopied: text.length };
        }
        const p = world.pages.get(to.pageId ?? '');
        if (!p) return { success: false, error: 'Destination page not found' };
        p.content = to.mode === 'append' ? p.content + text : text;
        return { success: true, pageId: p.id, bytesCopied: text.length };
      },
    }),
    load_skill: tool({
      description: 'Load a skill or command by name: returns its instructions and its resource pages.',
      inputSchema: z.object({ name: z.string() }),
      execute: async ({ name }) => {
        const c = world.commands.find((x) => x.trigger === name);
        if (!c) return { success: false, error: `No skill named ${name}` };
        const entry = world.pages.get(c.entryPageId);
        const resources = [...world.pages.values()].filter((p) => p.parentId === c.entryPageId).map((p) => ({ id: p.id, title: p.title, type: p.type }));
        return { success: true, name, instructions: entry?.content ?? '', resources };
      },
    }),
    create_command: tool({
      description: "Register a page as a slash command — this is how you save a reusable skill. Agents see it in their commands list and load it with load_skill. Ask the user before saving one they did not ask for.",
      inputSchema: z.object({ trigger: z.string(), description: z.string(), entryPageId: z.string(), driveId: z.string().optional() }),
      execute: async ({ trigger, description, entryPageId }) => {
        if (!world.pages.has(entryPageId)) return { success: false, error: 'Entry page not found' };
        world.commands.push({ trigger, description, entryPageId });
        return { success: true, trigger, message: `Command /${trigger} created successfully` };
      },
    }),
    list_commands: tool({
      description: 'List slash commands (skills) available to you.',
      inputSchema: z.object({}),
      execute: async () => ({ commands: world.commands }),
    }),
    bash: tool({
      description: "Omit environmentId to use this conversation's current machine. Run a shell command in the named environment. Returns stdout, stderr, the exit code. The filesystem is that environment's own and persists across turns.",
      inputSchema: z.object({ environmentId: z.string().optional(), command: z.string().min(1), cwd: z.string().optional(), timeoutMs: z.number().int().positive().optional() }).strict(),
      execute: async ({ command, cwd, timeoutMs }) => sandboxExec(ws, cwd ? `cd ${cwd} && ${command}` : command, timeoutMs),
    }),
    writeFile: tool({
      description: "Omit environmentId to use this conversation's current machine. Write a file inside the named environment. A relative path resolves from that environment's root and cannot escape it.",
      inputSchema: z.object({ environmentId: z.string().optional(), path: z.string().min(1), content: z.string() }).strict(),
      execute: async ({ path, content }) => {
        const abs = wsPath(ws, path);
        mkdirSync(dirname(abs), { recursive: true });
        // The real sandbox has a /workspace root; this one maps it, in a tool's input file too.
        writeFileSync(abs, path.startsWith('.pagespace/tools/') && path.endsWith('.json') ? content.replaceAll('/workspace', realpathSync(ws)) : content);
        return { success: true, path, bytesWritten: content.length };
      },
    }),
    readFile: tool({
      description: "Omit environmentId to use this conversation's current machine. Read a file from the named environment.",
      inputSchema: z.object({ environmentId: z.string().optional(), path: z.string().min(1) }).strict(),
      execute: async ({ path }) => {
        const abs = wsPath(ws, path);
        if (!existsSync(abs)) return { success: false, error: 'File not found' };
        return { success: true, path, content: readFileSync(abs, 'utf8').slice(0, 30_000) };
      },
    }),
  };
  let tools: ToolSet = base;
  if (arm === 'B') {
    const mgmt = createCallableToolManagementTools({
      store: storeFor(world),
      access: {
        canViewPage: async () => true, canManageDrive: async () => true, driveDenied: async () => false, memberDriveIds: async () => [DRIVE_ID],
      },
      hashCode: (c) => String(c.length),
    });
    tools = { ...tools, ...mgmt };
    // The callable tools run through the same writeFile/bash (not counted again:
    // toolCalls counts what the MODEL called).
    const callable = buildCallableToolSet(
      loadedTools(world), { bash: base.bash as Tool, writeFile: base.writeFile as Tool }, undefined,
      async (toolId) => loadedTools(world).find((t) => t.id === toolId) ?? null,
    );
    tools = { ...tools, ...callable };
  }
  return Object.fromEntries(Object.entries(tools).map(([n, t]) => [n, wrap(n, t as Tool, counters)])) as ToolSet;
}

function systemPrompt(world: World, toolNames: string[], discoveryPrompt: string): string {
  const tree = [...world.pages.values()].map((p) => `- ${p.title} [${p.type}] (id: ${p.id}${p.parentId ? `, parent: ${p.parentId}` : ''})`).join('\n');
  const commands = world.commands.length
    ? `\n\nAVAILABLE COMMANDS (load with load_skill):\n${world.commands.map((c) => `/${c.trigger} — ${c.description}`).join('\n')}`
    : '';
  return [
    'You are PageSpace AI, the user\'s assistant inside their PageSpace workspace. Act, don\'t just describe. Verify before saying something is done.',
    discoveryPrompt.trim(),
    buildSelfExtensionPrompt(toolNames),
    `CURRENT DRIVE: Sales Ops (id: ${DRIVE_ID})\nPAGE TREE:\n${tree}${commands}`,
    'SANDBOX: you have a cloud sandbox (bash/readFile/writeFile). It resets between conversations; files the user mentions have been uploaded to /workspace.',
  ].join('\n\n');
}

// ── run ──
interface RunResult {
  scenario: string; arm: string; model: string; rep: number; phase: number;
  success: boolean; reused: boolean; savedReusable: boolean; toolCalls: number; toolErrors: number; steps: number;
  inputTokens: number; outputTokens: number; latencyMs: number; finalText: string; calls: Record<string, number>; trace: string[]; error?: string;
}

async function runPhase(sc: Scenario, phaseIdx: number, world: World, arm: 'A' | 'B', modelName: string, rep: number): Promise<RunResult> {
  const phase = sc.phases[phaseIdx];
  // Phase-entry state. A rate-limited attempt may have half-run tools (pages written,
  // tools saved, files left in the sandbox), so every retry starts from this snapshot
  // with a fresh workspace, fresh tool closures, fresh counters and a fresh timer:
  // the scored attempt is the only one any metric describes.
  const entry = structuredClone(world);
  const freshAttempt = () => {
    Object.assign(world, structuredClone(entry));
    const ws = mkdtempSync(join(tmpdir(), 'cte-ws-'));
    for (const [rel, content] of Object.entries(phase.files)) {
      mkdirSync(dirname(join(ws, rel)), { recursive: true });
      writeFileSync(join(ws, rel), content);
    }
    const counters: Counters = { calls: {}, errors: 0, trace: [] };
    const fullTools = buildTools(world, ws, arm, counters);
    const exposure = applyToolExposureMode(fullTools, 'search', ALWAYS_UPFRONT_TOOLS);
    exposure.tools.tool_search = wrap('tool_search', exposure.tools.tool_search as Tool, counters);
    exposure.tools.execute_tool = wrapDispatcher(exposure.tools.execute_tool as Tool, counters);
    return { ws, counters, exposure, toolNames: Object.keys(fullTools), started: Date.now() };
  };
  let attempt = freshAttempt();
  let text = '';
  let steps = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let error: string | undefined;
  // Rate limits are infrastructure, not agent behaviour: wait and retry the
  // whole generation rather than scoring a run the provider refused.
  for (let n = 0; ; n++) {
    try {
      const result = await generateText({
        model: model(modelName),
        system: systemPrompt(world, attempt.toolNames, attempt.exposure.toolDiscoveryPrompt),
        messages: [{ role: 'user', content: phase.user }],
        tools: attempt.exposure.tools,
        stopWhen: stepCountIs(MAX_STEPS),
        experimental_context: { userId: USER_ID },
        maxRetries: 3,
      });
      text = result.text;
      steps = result.steps.length;
      inputTokens = result.totalUsage.inputTokens ?? 0;
      outputTokens = result.totalUsage.outputTokens ?? 0;
      error = undefined;
      break;
    } catch (e) {
      error = (e as Error).message.slice(0, 300);
      if (!/rate limit|429|overloaded|temporarily/i.test(error) || n >= 6) break;
      await new Promise((r) => setTimeout(r, 30_000 * (n + 1)));
      attempt = freshAttempt();
    }
  }
  const { ws, counters, started } = attempt;
  const latencyMs = Date.now() - started;
  const toolCalls = Object.values(counters.calls).reduce((a, b) => a + b, 0);
  const check = phase.check({ text, ws, world, calls: counters.calls, trace: counters.trace });
  return {
    scenario: sc.id, arm, model: modelName, rep, phase: phaseIdx + 1, ...check,
    toolCalls, toolErrors: counters.errors, steps, inputTokens, outputTokens, latencyMs,
    finalText: text.slice(0, 600), calls: counters.calls, trace: counters.trace, ...(error && { error }),
  };
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const resultsPath = join(OUT, 'results.json');
  // --resume: keep every job whose phases all finished without an infrastructure
  // error, and rerun the rest from scratch (a later phase depends on an earlier one).
  const previous: RunResult[] = args.get('resume') === 'true' && existsSync(resultsPath)
    ? JSON.parse(readFileSync(resultsPath, 'utf8')) : [];
  const jobKey = (r: { scenario: string; model: string; arm: string; rep: number }) => `${r.scenario}|${r.model}|${r.arm}|${r.rep}`;
  const done = new Set<string>();
  for (const sc of SCENARIOS) {
    for (const key of new Set(previous.filter((r) => r.scenario === sc.id).map(jobKey))) {
      const runs = previous.filter((r) => jobKey(r) === key);
      if (runs.length === sc.phases.length && runs.every((r) => !r.error)) done.add(key);
    }
  }
  const results: RunResult[] = previous.filter((r) => done.has(jobKey(r)));
  const scenarios = SCENARIOS.filter((s) => !ONLY || ONLY.includes(s.id));
  const jobs: (() => Promise<void>)[] = [];
  for (const sc of scenarios) for (const m of MODELS) for (const arm of ARMS) for (let rep = 1; rep <= N; rep++) {
    if (done.has(jobKey({ scenario: sc.id, model: m, arm, rep }))) continue;
    jobs.push(async () => {
      const world = newWorld(sc.seed(arm));
      world.commands.push(...(sc.seedCommands?.(arm) ?? []));
      if (arm === 'B') {
        const store = storeFor(world);
        for (const t of sc.seedTools ?? []) {
          const page = world.pages.get(t.sourcePageId) as Page;
          await store.createTool(
            { userId: USER_ID, driveId: null, name: t.name, description: t.description, sourcePageId: t.sourcePageId, environmentId: null, timeoutMs: null, accounts: null, createdById: USER_ID },
            { runtime: t.runtime, code: page.content, codeSha256: String(page.content.length), inputSchema: t.inputSchema, sourcePageId: t.sourcePageId, publishedById: USER_ID },
          );
        }
      }
      for (let i = 0; i < sc.phases.length; i++) {
        const r = await runPhase(sc, i, world, arm, m, rep);
        results.push(r);
        console.log(`${sc.id} ${m} ${arm} #${rep} p${i + 1}: success=${r.success} reused=${r.reused} saved=${r.savedReusable} calls=${r.toolCalls} err=${r.toolErrors} ${Math.round(r.latencyMs / 1000)}s${r.error ? ' ERROR ' + r.error : ''}`);
        writeFileSync(resultsPath, JSON.stringify(results, null, 2));
        if (r.error) break;
      }
    });
  }
  const CONCURRENCY = Number(args.get('concurrency') ?? 4);
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < jobs.length) await jobs[next++]();
  }));
  writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 2));
  console.log(`\nwrote ${join(OUT, 'results.json')}`);
}

void main();
