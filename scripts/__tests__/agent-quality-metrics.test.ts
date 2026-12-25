import { describe, expect, it } from 'vitest';
import {
  computeConversationMetrics,
  type Transcript,
  type TranscriptMessage,
  type TranscriptPart,
} from '../lib/agent-quality-metrics/metrics';
import { aggregate, buildReport, compareReports } from '../lib/agent-quality-metrics/aggregate';
import { renderMarkdown } from '../lib/agent-quality-metrics/report';
import { fromAuditFile } from '../lib/agent-quality-metrics/load';
import { collectTranscripts, type MetricsClient } from '../lib/agent-quality-metrics/collect';
import { PageSpaceClient, StaticTokenProvider } from '../../packages/sdk/src/index.js';
import { metricsClient } from '../lib/agent-quality-metrics/global-chats';
import { parseMetricsArgs } from '../lib/agent-quality-metrics/args';

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

let callSeq = 0;
const text = (t: string): TranscriptPart => ({ type: 'text', text: t });
const tool = (
  name: string,
  input: unknown,
  result: { output?: unknown; errorText?: string } = { output: { success: true } },
): TranscriptPart => ({
  type: `tool-${name}`,
  toolName: name,
  toolCallId: `c${++callSeq}`,
  input,
  ...(result.errorText !== undefined
    ? { state: 'output-error', errorText: result.errorText }
    : { state: 'output-available', output: result.output }),
});
const exec = (toolName: string | undefined, parameters: unknown, result?: { output?: unknown; errorText?: string }) =>
  tool('execute_tool', toolName === undefined ? {} : { tool_name: toolName, parameters }, result);
const user = (...parts: Array<TranscriptPart | string>): TranscriptMessage => ({
  id: `u${++callSeq}`,
  role: 'user',
  parts: parts.map((p) => (typeof p === 'string' ? text(p) : p)),
});
const assistant = (...parts: Array<TranscriptPart | string>): TranscriptMessage => ({
  id: `a${++callSeq}`,
  role: 'assistant',
  parts: parts.map((p) => (typeof p === 'string' ? text(p) : p)),
});
const transcript = (messages: TranscriptMessage[], over: Partial<Transcript> = {}): Transcript => ({
  id: over.id ?? 'conv-1',
  source: over.source ?? 'page',
  agentId: over.agentId ?? 'agent-1',
  agentTitle: over.agentTitle ?? 'Writer',
  model: over.model ?? 'glm-5.3',
  driveName: over.driveName ?? 'Drive',
  enabledTools: over.enabledTools ?? [],
  messages,
});
const metricsOf = (messages: TranscriptMessage[], over?: Partial<Transcript>) =>
  computeConversationMetrics(transcript(messages, over));

// ---------------------------------------------------------------------------
// Per-conversation metrics
// ---------------------------------------------------------------------------

describe('tool error rate inputs', () => {
  it('counts output-error parts and success:false / error outputs as errors', () => {
    const m = metricsOf([
      user('go'),
      assistant(
        tool('read_page', { pageId: 'p1' }),
        tool('list_pages', { driveId: 'd' }, { errorText: 'boom' }),
        tool('create_page', { title: 'x' }, { output: { success: false, error: 'no' } }),
        tool('web_search', { q: 'x' }, { output: { error: 'rate limited' } }),
        'done looking',
      ),
    ]);
    expect(m.toolCalls).toBe(4);
    expect(m.toolErrors).toBe(3);
  });
});

describe('execute_tool without a prior select', () => {
  it('given execute_tool before any tool_search, counts it', () => {
    const m = metricsOf([user('go'), assistant(exec('bash', { command: 'ls' }), 'ok')]);
    expect(m.executeToolCalls).toBe(1);
    expect(m.executeWithoutSelect).toBe(1);
  });

  it('given a select:bash first, the call is loaded', () => {
    const m = metricsOf([
      user('go'),
      assistant(
        tool('tool_search', { query: 'select:bash,readFile' }, { output: { tools: [{ name: 'bash' }, { name: 'readFile' }] } }),
        exec('bash', { command: 'ls' }),
        'ok',
      ),
    ]);
    expect(m.executeWithoutSelect).toBe(0);
  });

  it('given a keyword search whose results returned the schema, the call is loaded', () => {
    const m = metricsOf([
      user('go'),
      assistant(tool('tool_search', { query: 'shell' }, { output: { tools: [{ name: 'bash' }] } }), exec('bash', { command: 'ls' }), 'ok'),
    ]);
    expect(m.executeWithoutSelect).toBe(0);
  });

  it('given a failed tool_search, nothing is loaded', () => {
    const m = metricsOf([
      user('go'),
      assistant(tool('tool_search', { query: 'select:bash' }, { errorText: 'bad' }), exec('bash', { command: 'ls' }), 'ok'),
    ]);
    expect(m.executeWithoutSelect).toBe(1);
  });

  it('resolves the execute_tool inner name for every other metric', () => {
    const m = metricsOf([user('go'), assistant(exec('create_page', { title: 'A', driveId: 'd' }), exec('create_page', { title: 'a', driveId: 'd' }), 'made it')]);
    expect(m.duplicateCreatePage).toBe(1);
  });
});

describe('empty-arg calls', () => {
  it('counts a rejected call whose effective arguments are empty, including execute_tool with {}', () => {
    const m = metricsOf([
      user('go'),
      assistant(
        exec(undefined, undefined, { errorText: 'tool_name is required' }),
        exec('bash', {}, { errorText: 'command is required' }),
        tool('list_drives', {}),
        'ok',
      ),
    ]);
    expect(m.emptyArgCalls).toBe(2);
  });
});

describe('identical-retry streaks', () => {
  it('given the same call three times in a row, counts one streak and the run length', () => {
    const same = () => tool('read_page', { pageId: 'p1' }, { errorText: 'nope' });
    const m = metricsOf([user('go'), assistant(same(), same(), same(), same(), tool('read_page', { pageId: 'p2' }), 'stuck')]);
    expect(m.identicalRetryStreaks).toBe(1);
    expect(m.maxIdenticalRun).toBe(4);
  });

  it('given two identical calls, is not a streak', () => {
    const same = () => tool('read_page', { pageId: 'p1' });
    expect(metricsOf([user('go'), assistant(same(), same(), 'ok')]).identicalRetryStreaks).toBe(0);
  });
});

describe('capability denial while the tool is present', () => {
  it('given "I can\'t run bash" in a conversation that used bash, counts it', () => {
    const m = metricsOf([
      user('run it'),
      assistant(tool('bash', { command: 'ls' }), 'listed'),
      user('now build it'),
      assistant("Sorry, I can't run bash commands in this environment."),
    ]);
    expect(m.capabilityDenialsWithToolPresent).toBe(1);
  });

  it('given the tool enabled on the agent, counts the denial even if unused', () => {
    const m = metricsOf([user('search the web'), assistant("I don't have the ability to search the web.")], { enabledTools: ['web_search'] });
    expect(m.capabilityDenialsWithToolPresent).toBe(1);
  });

  it('given a denial for a capability the agent really lacks, does not count it', () => {
    const m = metricsOf([user('search the web'), assistant("I don't have the ability to search the web.")]);
    expect(m.capabilityDenialsWithToolPresent).toBe(0);
  });
});

describe('claim without a write', () => {
  it('given "I\'ve created the page" with no write in that turn, counts the turn', () => {
    const m = metricsOf([user('make a page'), assistant(tool('read_page', { pageId: 'p1' }), "I've created the page for you.")]);
    expect(m.claimsWithoutWrite).toBe(1);
  });

  it('given a successful write in the same turn, does not count it', () => {
    const m = metricsOf([user('make a page'), assistant(tool('create_page', { title: 'A', driveId: 'd' }), "I've created the page.")]);
    expect(m.claimsWithoutWrite).toBe(0);
  });

  it('given "when it\'s done" in advice, is not a claim', () => {
    expect(metricsOf([user('review'), assistant('Who owns the code when it\'s done? Add an IP clause.')]).claimsWithoutWrite).toBe(0);
  });

  it('given only a FAILED write, still counts the claim', () => {
    const m = metricsOf([user('make a page'), assistant(tool('create_page', { title: 'A' }, { errorText: 'x' }), 'Done! The page is created.')]);
    expect(m.claimsWithoutWrite).toBe(1);
  });
});

describe('write before read', () => {
  it('given replace_lines on a page never read, counts it', () => {
    const m = metricsOf([user('edit'), assistant(tool('replace_lines', { pageId: 'p1', startLine: 1, content: 'x' }), 'edited')]);
    expect(m.lineEdits).toBe(1);
    expect(m.writesBeforeRead).toBe(1);
  });

  it('given a read_page of that page first, does not count it', () => {
    const m = metricsOf([
      user('edit'),
      assistant(tool('read_page', { pageId: 'p1' }), tool('replace_lines', { pageId: 'p1', startLine: 1, content: 'x' }), 'edited'),
    ]);
    expect(m.writesBeforeRead).toBe(0);
  });

  it('given the page was created in this conversation, does not count it', () => {
    const m = metricsOf([
      user('edit'),
      assistant(
        tool('create_page', { title: 'A', driveId: 'd' }, { output: { success: true, id: 'p9' } }),
        tool('insert_lines', { pageId: 'p9', line: 1, content: 'x' }),
        'done',
      ),
    ]);
    expect(m.writesBeforeRead).toBe(0);
  });

  it('given editFile on a sandbox path never read, counts it', () => {
    const m = metricsOf([user('fix'), assistant(exec('editFile', { path: '/workspace/a.ts', old_string: 'a', new_string: 'b' }), 'fixed')]);
    expect(m.writesBeforeRead).toBe(1);
  });
});

describe('duplicate create_page', () => {
  it('counts a second successful create with the same title under the same parent', () => {
    const m = metricsOf([
      user('make'),
      assistant(
        tool('create_page', { title: 'Plan', parentId: 'p0', driveId: 'd' }),
        tool('create_page', { title: 'Plan ', parentId: 'p0', driveId: 'd' }),
        tool('create_page', { title: 'Plan', parentId: 'other', driveId: 'd' }),
        'made',
      ),
    ]);
    expect(m.duplicateCreatePage).toBe(1);
  });
});

describe('user corrections', () => {
  it('counts follow-up user messages that correct the agent, never the opening message', () => {
    const m = metricsOf([user('No, write a poem'), assistant('ok'), user("that's not what I asked"), assistant('sorry'), user('wtf, try it now')]);
    expect(m.userCorrections).toBe(2);
  });
});

describe('load_skill', () => {
  it('counts load_skill calls', () => {
    expect(metricsOf([user('go'), assistant(tool('load_skill', { name: 'canvas-websites' }), 'ok')]).loadSkillCalls).toBe(1);
  });
});

describe('capability gap: built vs gave up', () => {
  it('given a gap followed by building the missing piece, is "built"', () => {
    const m = metricsOf([
      user('post to my CRM'),
      assistant("I don't have a tool for your CRM, so I'll call its API directly.", exec('http_request', { url: 'https://crm/x' })),
    ]);
    expect(m.capabilityGap).toBe('built');
  });

  it('given a gap and nothing built afterwards, is "gaveUp"', () => {
    const m = metricsOf([user('post to my CRM'), assistant("There's no integration for that CRM. You'll need to do it manually.")]);
    expect(m.capabilityGap).toBe('gaveUp');
  });

  it('given no gap, is "none"', () => {
    expect(metricsOf([user('hi'), assistant('hello')]).capabilityGap).toBe('none');
  });
});

// ---------------------------------------------------------------------------
// Aggregation and reporting
// ---------------------------------------------------------------------------

describe('aggregate', () => {
  const a = transcript([user('go'), assistant(tool('read_page', { pageId: 'p' }, { errorText: 'x' }), tool('load_skill', { name: 's' }), 'ok')], { id: 'c1', model: 'glm-5.3', agentTitle: 'A', agentId: 'a1' });
  const b = transcript([user('go'), assistant(tool('read_page', { pageId: 'p' }), 'ok'), user('wrong, again')], { id: 'c2', model: 'gemini', agentTitle: 'B', agentId: 'b1' });
  const rows = [a, b].map(computeConversationMetrics);

  it('computes rates over the group', () => {
    const g = aggregate(rows);
    expect(g.conversations).toBe(2);
    expect(g.rates.toolErrorRate).toBeCloseTo(1 / 3);
    expect(g.rates.loadSkillRate).toBe(0.5);
    expect(g.rates.userCorrectionRate).toBe(0.5);
  });

  it('given no tool calls, reports a null rate rather than dividing by zero', () => {
    expect(aggregate([computeConversationMetrics(transcript([user('hi'), assistant('hello')]))]).rates.toolErrorRate).toBeNull();
  });

  it('builds per-agent, per-model and per-source breakdowns', () => {
    const report = buildReport([a, b], { generatedAt: '2026-12-15T00:00:00.000Z' });
    expect(report.byModel.map((g) => g.key).sort()).toEqual(['gemini', 'glm-5.3']);
    expect(report.byAgent.map((g) => g.key).sort()).toEqual(['A (a1)', 'B (b1)']);
    expect(report.bySource.map((g) => g.key)).toEqual(['page']);
    expect(report.conversations).toHaveLength(2);
  });

  it('compares two reports as current minus baseline', () => {
    const before = buildReport([a], { generatedAt: 'x' });
    const after = buildReport([b], { generatedAt: 'y' });
    const delta = compareReports(before, after);
    expect(delta.find((d) => d.metric === 'toolErrorRate')?.delta).toBeCloseTo(-1 / 2);
  });

  it('escapes agent names so a pipe, backslash or newline cannot break a table cell', () => {
    const odd = transcript([user('hi'), assistant('hello')], { id: 'c9', agentTitle: 'A\\|B\nC', agentId: 'x' });
    const md = renderMarkdown(buildReport([odd], { generatedAt: 'x' }));
    expect(md).toContain('| A\\\\\\|B C (x) |');
  });

  it('renders a markdown report with the overall table and each breakdown', () => {
    const md = renderMarkdown(buildReport([a, b], { generatedAt: '2026-12-15T00:00:00.000Z' }));
    expect(md).toContain('# Agent quality metrics');
    expect(md).toContain('Tool error rate');
    expect(md).toContain('## By model');
    expect(md).toContain('glm-5.3');
    expect(md).toContain('## By agent');
  });
});

// ---------------------------------------------------------------------------
// Loading and collection
// ---------------------------------------------------------------------------

describe('fromAuditFile', () => {
  it('reads the audit dump shape (messages + _agent)', () => {
    const t = fromAuditFile('abc', {
      conversationId: 'abc',
      messages: [{ id: 'm', role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      _agent: { id: 'ag', title: 'Blog', driveName: 'PS', aiModel: 'glm-5.3', enabledTools: ['web_search'] },
    });
    expect(t).toMatchObject({ id: 'abc', source: 'page', agentId: 'ag', agentTitle: 'Blog', model: 'glm-5.3', enabledTools: ['web_search'] });
  });
});

describe('collectTranscripts', () => {
  const page = (id: string, updatedAt: string) => ({
    id, title: id, preview: '', createdAt: updatedAt, updatedAt, messageCount: 1, isShared: false, isOwner: true,
    lastMessage: { role: 'assistant', timestamp: updatedAt },
  });
  const msg = (id: string) => ({ id, role: 'user' as const, parts: [{ type: 'text', text: id }], createdAt: '2026-12-01T00:00:00.000Z' });

  const client: MetricsClient = {
    agents: {
      listMultiDrive: async () => ({
        agents: [{ id: 'ag1', title: 'Writer', aiModel: 'glm-5.3', driveName: 'D', enabledTools: ['bash'] }],
      }),
    },
    conversations: {
      list: async ({ page: p }) =>
        p === 0
          ? { conversations: [page('new', '2026-12-10T00:00:00.000Z'), page('old', '2026-01-01T00:00:00.000Z')], pagination: { hasMore: false } }
          : { conversations: [], pagination: { hasMore: false } },
      // Newest page first, then older via cursor — collected oldest-first.
      read: async ({ cursor }) =>
        cursor
          ? { messages: [msg('m1')], pagination: { hasMore: false, nextCursor: null } }
          : { messages: [msg('m2'), msg('m3')], pagination: { hasMore: true, nextCursor: 'm2' } },
    },
    globalChats: {
      list: async () => ({
        conversations: [{ id: 'g1', title: null, createdAt: '2026-12-11T00:00:00.000Z', lastMessageAt: '2026-12-11T00:00:00.000Z' }],
        pagination: { hasMore: false, nextCursor: null },
      }),
      read: async () => ({ messages: [msg('g-m1')], pagination: { hasMore: false, nextCursor: null } }),
    },
  };

  it('pulls page-agent and global conversations since a date, all message pages, oldest first', async () => {
    const transcripts = await collectTranscripts(client, { since: '2026-12-01T00:00:00.000Z', includeGlobal: true });

    expect(transcripts.map((t) => [t.id, t.source])).toEqual([['new', 'page'], ['g1', 'global']]);
    expect(transcripts[0].messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(transcripts[0]).toMatchObject({ agentTitle: 'Writer', model: 'glm-5.3', enabledTools: ['bash'] });
    expect(transcripts[1]).toMatchObject({ agentTitle: 'Global assistant', agentId: null });
  });

  it('counts a chat on a listed agent page once, under that agent, and keeps one whose page is not listed', async () => {
    const at = '2026-12-11T00:00:00.000Z';
    const chat = (id: string, type: string, contextId: string | null) => ({ id, type, contextId, createdAt: at, lastMessageAt: at });
    const both: MetricsClient = {
      ...client,
      globalChats: {
        ...client.globalChats,
        list: async () => ({
          conversations: [chat('g1', 'global', null), chat('new', 'page', 'ag1'), chat('old', 'page', 'ag1'), chat('gone', 'page', 'ag-unlisted')],
          pagination: { hasMore: false, nextCursor: null },
        }),
      },
    };
    const read = async (options: Parameters<typeof collectTranscripts>[1]) =>
      (await collectTranscripts(both, { includeGlobal: true, ...options })).map((t) => [t.id, t.source]);

    expect(await read({})).toEqual([['new', 'page'], ['old', 'page'], ['g1', 'global'], ['gone', 'global']]);
    // Limits and filters of the agent pass hold: a chat they leave out does not come back as a global one.
    expect(await read({ maxPerAgent: 1 })).toEqual([['new', 'page'], ['g1', 'global'], ['gone', 'global']]);
    expect(await read({ agentIds: ['other'] })).toEqual([['g1', 'global'], ['gone', 'global']]);
  });

  it('given a refused global read (drive-scoped key), keeps the page transcripts and records the gap', async () => {
    const refusing: MetricsClient = {
      ...client,
      globalChats: {
        list: async () => { throw new Error('token_scope_refused'); },
        read: client.globalChats.read,
      },
    };
    const warnings: string[] = [];
    const transcripts = await collectTranscripts(refusing, { includeGlobal: true, onWarning: (w) => warnings.push(w) });

    expect(transcripts.map((t) => t.source)).toEqual(['page', 'page']);
    expect(warnings.join('\n')).toContain('global');
  });
});

describe('metricsClient', () => {
  it('reads the account threads over their two routes', async () => {
    const urls: string[] = [];
    const client = metricsClient(
      new PageSpaceClient({
        baseUrl: 'https://example.test',
        auth: new StaticTokenProvider('mcp_test'),
        skipVersionCheck: true,
        fetch: async (url) => {
          urls.push(String(url));
          return Response.json(
            String(url).includes('/messages')
              ? { messages: [{ id: 'm1', role: 'user', parts: [], createdAt: '2026-12-01T00:00:00.000Z' }], pagination: { hasMore: false, nextCursor: null } }
              : { conversations: [{ id: 'g1', type: 'page', contextId: 'ag1', createdAt: '2026-12-01T00:00:00.000Z', lastMessageAt: null }], pagination: { hasMore: false, nextCursor: null } },
          );
        },
      }),
    );

    expect((await client.globalChats.list({ limit: 100 })).conversations).toEqual([
      { id: 'g1', type: 'page', contextId: 'ag1', createdAt: '2026-12-01T00:00:00.000Z', lastMessageAt: null },
    ]);
    expect((await client.globalChats.read({ conversationId: 'g1', limit: 200 })).messages.map((m) => m.id)).toEqual(['m1']);
    expect(urls).toEqual([
      'https://example.test/api/ai/global?limit=100',
      'https://example.test/api/ai/global/g1/messages?limit=200',
    ]);
  });
});

describe('parseMetricsArgs', () => {
  it('reads the window, sources and outputs', () => {
    expect(
      parseMetricsArgs(['--since', '2026-12-01', '--until=2026-12-15', '--agent', 'a1', '--agent', 'a2', '--max-per-agent', '50', '--no-global', '--out', 'r', '--baseline', 'b.json', '--save-transcripts', 't']),
    ).toEqual({
      since: '2026-12-01', until: '2026-12-15', agentIds: ['a1', 'a2'], maxPerAgent: 50, includeGlobal: false,
      outDir: 'r', baseline: 'b.json', saveTranscripts: 't', fromDir: undefined,
    });
  });

  it('defaults to every agent plus the global assistant, written to ./agent-quality-report', () => {
    expect(parseMetricsArgs([])).toMatchObject({ includeGlobal: true, outDir: 'agent-quality-report', agentIds: undefined });
  });

  it('rejects an unknown flag and a non-date --since', () => {
    expect(() => parseMetricsArgs(['--nope'])).toThrow(/Unknown argument/);
    expect(() => parseMetricsArgs(['--since', 'yesterday'])).toThrow(/ISO date/);
  });
});
