import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { createMockOpenRouter, MOCK_COST_DOLLARS } from '../mock-openrouter';

/**
 * Support-level tests for the controllable stream modes (7.0a). They drive the mock over
 * real HTTP — the same surface the web app and the Playwright specs use — so the pacing,
 * the hold/release handshake and the abort safety are proven without a database, a web
 * app, or a browser.
 *
 * Every model name below is deliberately one the APP would send (`z-ai/glm-5.3-flash`, the
 * id it substitutes in): pacing is selected by mode alone, so these tests exercise the same
 * door a real send comes through.
 *
 * The default (instant) path is asserted here too: metering specs 09-14 depend on it and
 * this leaf must not perturb it.
 */

/** The id the app actually sends, post model-substitution. Pacing must not depend on it. */
const APP_MODEL = 'z-ai/glm-5.3-flash';

async function setMode(mode: 'instant' | 'slow' | 'held', pacing?: { chunks?: number; intervalMs?: number }) {
  await fetch(`${base}/__stream-config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode, ...pacing }),
  });
}

let server: Server;
let base: string;

beforeAll(async () => {
  server = createMockOpenRouter();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

afterEach(async () => {
  await fetch(`${base}/__reset`, { method: 'POST' });
});

interface ParsedChunk {
  choices?: { delta?: { content?: string }; finish_reason?: string | null }[];
  usage?: { cost?: number };
}

/** `Array.prototype.at` is past this tsconfig's lib target. */
const last = <T>(arr: T[]): T | undefined => arr[arr.length - 1];

/** Split an SSE body into its parsed `data:` payloads, dropping the [DONE] sentinel. */
function parseSse(body: string): { chunks: ParsedChunk[]; done: boolean } {
  const datas = body
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data: '))
    .map((block) => block.slice('data: '.length));
  return {
    chunks: datas.filter((d) => d !== '[DONE]').map((d) => JSON.parse(d) as ParsedChunk),
    done: datas.includes('[DONE]'),
  };
}

function completions(model: string, signal?: AbortSignal): Promise<Response> {
  return fetch(`${base}/api/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'ping' }] }),
    signal,
  });
}

/** Just the counts — `/__streams` also reports `mode`, asserted separately below. */
async function readStreams(): Promise<{ open: number; held: number }> {
  const res = await fetch(`${base}/__streams`);
  const { open, held } = (await res.json()) as { open: number; held: number; mode: string };
  return { open, held };
}

async function readMode(): Promise<string> {
  const res = await fetch(`${base}/__streams`);
  return ((await res.json()) as { mode: string }).mode;
}

/** Read an SSE response to completion, timestamping each content chunk as it arrives. */
async function readWithTimings(res: Response): Promise<{ body: string; contentAt: number[] }> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let body = '';
  const contentAt: number[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    body += text;
    for (const _ of text.matchAll(/"content":"/g)) contentAt.push(Date.now());
  }
  return { body, contentAt };
}

describe('mock OpenRouter — default (instant) path is untouched', () => {
  it('given an ordinary model, should stream one content chunk + usage + [DONE] and end', async () => {
    const res = await completions('e2e/stub-model');
    const { chunks, done } = parseSse(await res.text());

    const contents = chunks.flatMap((c) => c.choices?.[0]?.delta?.content ?? []);
    expect(contents).toEqual(['pong']);
    expect(last(chunks)?.usage?.cost).toBe(MOCK_COST_DOLLARS);
    expect(done).toBe(true);
  });

  it('given a non-stream request, should return a JSON completion carrying usage.cost', async () => {
    const res = await fetch(`${base}/api/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'e2e/stub-model', messages: [] }),
    });
    const json = (await res.json()) as ParsedChunk & {
      choices: { message: { content: string } }[];
    };
    expect(json.choices[0].message.content).toBe('pong');
    expect(json.usage?.cost).toBe(MOCK_COST_DOLLARS);
  });
});

describe('mock OpenRouter — slow-stream mode', () => {
  it('given slow mode, should deliver >2 content chunks separated in time, then usage + [DONE]', async () => {
    await setMode('slow', { chunks: 4, intervalMs: 60 });

    const res = await completions(APP_MODEL);
    const { body, contentAt } = await readWithTimings(res);
    const { chunks, done } = parseSse(body);

    const contents = chunks.flatMap((c) => c.choices?.[0]?.delta?.content ?? []);
    expect(contents.length).toBe(4);
    expect(contents.length).toBeGreaterThan(2);
    // Separated in time: the pacing is real, not a synchronous burst.
    expect(last(contentAt)! - contentAt[0]).toBeGreaterThanOrEqual(60);
    expect(last(chunks)?.usage?.cost).toBe(MOCK_COST_DOLLARS);
    expect(last(chunks)?.choices?.[0]?.finish_reason).toBe('stop');
    expect(done).toBe(true);
  });

  it('given a completed slow stream, should leave no open streams behind', async () => {
    await setMode('slow', { chunks: 2, intervalMs: 10 });
    const res = await completions(APP_MODEL);
    await res.text();

    expect(await readStreams()).toEqual({ open: 0, held: 0 });
  });
});

describe('mock OpenRouter — held-stream mode', () => {
  it('given held mode, should send a first chunk and stay open until released', async () => {
    await setMode('held');
    const res = await completions(APP_MODEL);
    const reader = res.body!.getReader();

    // First chunk arrives immediately — the UI has a live bubble to assert on.
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain('"content":"');
    expect(first).not.toContain('[DONE]');

    await expect.poll(readStreams).toEqual({ open: 1, held: 1 });

    await fetch(`${base}/__release-stream`, { method: 'POST' });

    let rest = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    const { chunks, done } = parseSse(rest);
    expect(last(chunks)?.usage?.cost).toBe(MOCK_COST_DOLLARS);
    expect(done).toBe(true);
    expect(await readStreams()).toEqual({ open: 0, held: 0 });
  });

  it('given two held streams, should release both on one /__release-stream', async () => {
    await setMode('held');
    const [a, b] = await Promise.all([completions(APP_MODEL), completions(APP_MODEL)]);
    await expect.poll(readStreams).toEqual({ open: 2, held: 2 });

    await fetch(`${base}/__release-stream`, { method: 'POST' });
    const [bodyA, bodyB] = await Promise.all([a.text(), b.text()]);

    expect(parseSse(bodyA).done).toBe(true);
    expect(parseSse(bodyB).done).toBe(true);
    expect(await readStreams()).toEqual({ open: 0, held: 0 });
  });
});

describe('mock OpenRouter — explicit mode override (what the app actually needs)', () => {
  // The app rewrites unknown model ids to DEFAULT_MODEL before calling the provider
  // (resolveProviderModel → isValidModel), so `e2e/slow-stream` NEVER reaches the mock from a
  // real send. The mode override is the only pacing control that survives that substitution.
  it('given mode=held, should hold a stream opened under ANY model name', async () => {
    await fetch(`${base}/__stream-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'held' }),
    });

    // The substituted model the app really sends — not a pacing model name.
    const res = await completions('openai/gpt-5.4-nano');
    await expect.poll(readStreams).toEqual({ open: 1, held: 1 });

    await fetch(`${base}/__release-stream`, { method: 'POST' });
    expect(parseSse(await res.text()).done).toBe(true);
  });

  it('given mode=slow, should pace a stream opened under ANY model name', async () => {
    await fetch(`${base}/__stream-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'slow', chunks: 3, intervalMs: 50 }),
    });

    const res = await completions('openai/gpt-5.4-nano');
    const { body } = await readWithTimings(res);
    const { chunks, done } = parseSse(body);

    expect(chunks.flatMap((c) => c.choices?.[0]?.delta?.content ?? []).length).toBe(3);
    expect(done).toBe(true);
  });

  it('given a mode is set, should report it via /__streams so a spec can tell "finished" from "never applied"', async () => {
    expect(await readMode()).toBe('instant');
    await fetch(`${base}/__stream-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'slow' }),
    });
    expect(await readMode()).toBe('slow');
    await fetch(`${base}/__reset`, { method: 'POST' });
    expect(await readMode()).toBe('instant');
  });

  it('given no mode set, should keep the instant default so metering specs are unaffected', async () => {
    const res = await completions('openai/gpt-5.4-nano');
    const { chunks } = parseSse(await res.text());
    expect(chunks.flatMap((c) => c.choices?.[0]?.delta?.content ?? [])).toEqual(['pong']);
  });

  it('given /__reset after a mode was set, should restore the instant default', async () => {
    await fetch(`${base}/__stream-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'held' }),
    });
    await fetch(`${base}/__reset`, { method: 'POST' });

    // Would hang forever if the mode leaked past reset.
    const res = await completions('openai/gpt-5.4-nano');
    const { chunks, done } = parseSse(await res.text());
    expect(chunks.flatMap((c) => c.choices?.[0]?.delta?.content ?? [])).toEqual(['pong']);
    expect(done).toBe(true);
  });
});

describe('mock OpenRouter — abort safety and reset', () => {
  it('given a client that aborts mid-stream, should drop the stream without crashing the server', async () => {
    await setMode('slow', { chunks: 50, intervalMs: 30 });
    const controller = new AbortController();
    const res = await completions(APP_MODEL, controller.signal);
    const reader = res.body!.getReader();
    await reader.read();
    controller.abort();

    // The server survives and stops accounting the aborted stream.
    await expect.poll(readStreams).toEqual({ open: 0, held: 0 });
    const health = await fetch(`${base}/__health`);
    expect(await health.json()).toEqual({ ok: true });
  });

  // The live-window count is what a Stop spec asserts web hung up on: a held stream must stop
  // counting the moment its client goes away. This holds on Node, where the mock runs
  // (playwright.config.ts); on Bun 1.3.12 a node:http server never learns of the hang-up, so
  // this test fails there and the held stream reads "open" forever.
  it('given a client that hangs up on a held stream, should stop counting it open', async () => {
    await setMode('held');
    const controller = new AbortController();
    const res = await completions(APP_MODEL, controller.signal);
    await res.body!.getReader().read();
    expect(await readStreams()).toEqual({ open: 1, held: 1 });

    controller.abort();

    await expect.poll(readStreams).toEqual({ open: 0, held: 0 });
    const released = (await (await fetch(`${base}/__release-stream`, { method: 'POST' })).json()) as { released: number };
    expect(released.released, 'a hung-up stream must not be left to release').toBe(0);
  });

  it('given a held stream, should release it and restore default config on /__reset', async () => {
    await setMode('held');
    const res = await completions(APP_MODEL);
    await expect.poll(readStreams).toEqual({ open: 1, held: 1 });

    await fetch(`${base}/__reset`, { method: 'POST' });

    const { done } = parseSse(await res.text());
    expect(done, 'a held stream must not leak across specs').toBe(true);
    expect(await readStreams()).toEqual({ open: 0, held: 0 });

    const calls = await fetch(`${base}/__calls`);
    expect(((await calls.json()) as { count: number }).count).toBe(0);
  });

  it('given a paced stream, should still record the call for the metering recorder', async () => {
    await setMode('slow', { chunks: 1, intervalMs: 5 });
    const res = await completions(APP_MODEL);
    await res.text();

    const calls = await fetch(`${base}/__calls`);
    const json = (await calls.json()) as { count: number; requests: { model: string }[] };
    expect(json.count).toBe(1);
    expect(json.requests[0].model).toBe(APP_MODEL);
  });
});

it('emits one configured provider tool call, then restores the normal response', async () => {
  await fetch(`${base}/__next-tool`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'ask_user', arguments: { questions: [] } }) });
  const first = await (await completions(APP_MODEL)).text();
  expect(first).toContain('ask_user');
  expect(first).toContain('tool_calls');
  const second = await (await completions(APP_MODEL)).text();
  expect(second).toContain('pong');
  expect(second).not.toContain('tool_calls');
});

it('answers a non-streaming request with the scripted tool call, and records the tools each request offered', async () => {
  await fetch(`${base}/__reset`, { method: 'POST' });
  await fetch(`${base}/__next-tool`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'notify_user', arguments: { title: 't', message: 'm' } }) });
  const offered = [{ type: 'function', function: { name: 'notify_user', parameters: {} } }, { type: 'function', function: { name: 'read_page', parameters: {} } }];
  const res = await fetch(`${base}/api/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: APP_MODEL, stream: false, messages: [{ role: 'user', content: 'ping' }], tools: offered }),
  });
  const json = (await res.json()) as { choices: { message: { tool_calls?: { function: { name: string } }[] }; finish_reason: string }[] };
  expect(json.choices[0].finish_reason).toBe('tool_calls');
  expect(json.choices[0].message.tool_calls?.[0].function.name).toBe('notify_user');

  const calls = (await (await fetch(`${base}/__calls`)).json()) as { requests: { tools: string[] }[] };
  expect(calls.requests[calls.requests.length - 1]?.tools).toEqual(['notify_user', 'read_page']);
});

it('keeps a prompt-scoped tool for the intended streaming request', async () => {
  await fetch(`${base}/__next-tool`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'show_page', arguments: { pageId: 'notes' }, prompt: 'Show the notes' }),
  });
  const reply = async (stream: boolean, content: string) => (await fetch(`${base}/api/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: APP_MODEL, stream, messages: [{ role: 'user', content }] }),
  })).text();

  expect(await reply(false, 'Summarize: Show the notes')).not.toContain('tool_calls');
  expect(await reply(true, 'Other chat')).not.toContain('tool_calls');
  expect(await reply(true, 'Show the notes')).toContain('show_page');
  expect(await reply(true, 'Show the notes')).not.toContain('tool_calls');
});
