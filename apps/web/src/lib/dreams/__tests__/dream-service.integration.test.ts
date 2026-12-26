// @vitest-environment node
/**
 * A dream end to end against PostgreSQL (SLP-3.2 – SLP-3.4): the real
 * selector read, the real gather, the real credit gate and usage tracking,
 * and the real page service writing Agent Memory and the journal. Only the
 * model is a stand-in (an AI SDK mock language model behind the provider
 * seam), since no test may call a real one.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { Client } from 'pg';
import type { AddressInfo } from 'node:net';
import { MockLanguageModelV3 } from 'ai/test';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversationMoves } from '@pagespace/db/schema/conversation-moves';
import { drives, pages } from '@pagespace/db/schema/core';
import { agentDreams } from '@pagespace/db/schema/agent-dreams';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { activityLogs, aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { pageVersions } from '@pagespace/db/schema/versioning';
import { organizations, orgMembers } from '@pagespace/db/schema/organizations';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { provisionImagoAgentsInTransaction } from '@pagespace/lib/agents/provision-imago-agents';
import { storeImagoDriveChoice } from '@pagespace/lib/agents/imago-reach';
import { getDerivedPageOrgIds } from '@pagespace/lib/organizations/policy-reader';
import { canUserViewPage } from '@pagespace/lib/permissions/permissions';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { MEMORY_PAGE_TITLE, getAgentMemoryContext } from '@/lib/ai/core/agent-memory';
import type { ProviderResult } from '@/lib/ai/core/provider-factory';
import { runDream, type DreamDeps, type ResolveDreamProvider } from '../dream-service';
import { gatherDreamInputs } from '../dream-gather';
import { loadDreamCandidates } from '../dream-candidates';
import { manualDreamsInLastDay, recentDreams } from '../dream-status';
import { pageService } from '@/services/api/page-service';
import type { DreamOutput } from '../dream-prompt';
import { DREAM_CHECK_IN_TITLE } from '../dream-check-ins';

// Page content is stored in an S3 bucket. This suite has none, so a small in-memory S3 serves
// path-style PUT/HEAD/GET on loopback: page writes, page versions and activity all take the real path.
const bucket = new Map<string, Buffer>();
const s3 = createServer((req, res) => {
  const key = decodeURIComponent(new URL(req.url ?? '/', 'http://s3.local').pathname);
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    if (req.method === 'PUT') {
      const copySource = req.headers['x-amz-copy-source'];
      const body = typeof copySource === 'string' ? bucket.get(`/${decodeURIComponent(copySource).replace(/^\//, '')}`) : Buffer.concat(chunks);
      bucket.set(key, body ?? Buffer.alloc(0));
      res.writeHead(200, { ETag: '"etag"', 'Content-Type': 'application/xml' });
      res.end(typeof copySource === 'string' ? '<CopyObjectResult><ETag>"etag"</ETag></CopyObjectResult>' : '');
      return;
    }
    const stored = bucket.get(key);
    if (!stored) {
      res.writeHead(404, { 'Content-Type': 'application/xml' });
      res.end(req.method === 'HEAD' ? undefined : '<Error><Code>NoSuchKey</Code></Error>');
      return;
    }
    res.writeHead(200, { 'Content-Length': stored.length, 'Content-Type': 'text/plain' });
    res.end(req.method === 'HEAD' ? undefined : stored);
  });
});

beforeAll(async () => {
  await new Promise<void>((resolve) => s3.listen(0, '127.0.0.1', resolve));
  const { port } = s3.address() as AddressInfo;
  process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${port}`;
  process.env.AWS_REGION = 'auto';
  process.env.AWS_ACCESS_KEY_ID = 'test';
  process.env.AWS_SECRET_ACCESS_KEY = 'test-not-a-secret';
  process.env.BUCKET_NAME = 'pagespace-test';
});

const HOUR = 60 * 60 * 1000;
const created = { users: [] as string[], orgs: [] as string[] };

afterAll(async () => {
  await new Promise<void>((resolve) => s3.close(() => resolve()));
  if (created.orgs.length) {
    await db.delete(orgMembers).where(inArray(orgMembers.orgId, created.orgs));
  }
  if (created.users.length) {
    await deleteDrives(inArray(drives.ownerId, created.users));
    if (created.orgs.length) await db.delete(organizations).where(inArray(organizations.id, created.orgs));
    await db.delete(users).where(inArray(users.id, created.users));
  }
});

const usage = {
  inputTokens: { total: 1200, noCache: 1200, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 300, text: 300, reasoning: 0 },
};

/** A provider seam that answers with `output` and records what the dream asked of it. */
function fakeProvider(
  output: DreamOutput,
  calls: Parameters<ResolveDreamProvider>[] = [],
  prompts: string[] = [],
  { modelName = 'mock-dream', temperatures = [] }: { modelName?: string; temperatures?: Array<number | undefined> } = {},
): ResolveDreamProvider {
  return async (...args) => {
    calls.push(args);
    const result: ProviderResult = {
      // Ollama is metering-exempt: the real credit gate runs its tier check and admits without a hold.
      provider: 'ollama',
      modelName,
      keySource: 'managed',
      model: new MockLanguageModelV3({
        doGenerate: async (options) => {
          prompts.push(JSON.stringify(options.prompt));
          temperatures.push(options.temperature);
          return {
            content: [{ type: 'text', text: JSON.stringify(output) }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage,
            warnings: [],
          };
        },
      }),
    };
    return result;
  };
}

function deps(resolveProvider: ResolveDreamProvider, now = new Date()): DreamDeps {
  return { now: () => now, resolveProvider, onPrem: () => false };
}

const OUTPUT: DreamOutput = {
  memory: {
    sections: [
      { heading: 'Decisions', entries: ['Launch review moved to Friday', 'Pricing doc stays in Drafts'] },
      // Absent from every input: must never reach the page.
      { heading: 'Context', entries: ['Owner is allergic to peanuts and lives in Denver'] },
    ],
  },
  journal: {
    whatHappened: ['You moved the launch review to Friday'],
    patterns: ['You keep the pricing doc in Drafts'],
    openThreads: ['The launch review agenda is not written yet'],
  },
  followUps: [{ topic: 'Check whether the launch review agenda was written', reason: 'The launch review moved to Friday and the agenda is not written yet' }],
};

async function owner(tier: 'pro' | 'free' = 'pro') {
  const user = await factories.createUser({ subscriptionTier: tier, timezone: 'America/New_York' });
  created.users.push(user.id);
  return user;
}

async function agentIn(driveId: string, overrides: Partial<typeof pages.$inferInsert> = {}) {
  return factories.createPage(driveId, { type: 'AI_CHAT', title: 'Planner', content: '', dreamEnabled: true, ...overrides });
}

async function talk(agentPageId: string, userId: string, at = new Date(Date.now() - 6 * HOUR)) {
  const conversationId = createId();
  await factories.createChatMessage(agentPageId, {
    conversationId,
    userId,
    role: 'user',
    content: 'Let\'s move the launch review to Friday and keep the pricing doc in Drafts. The launch review agenda is not written yet.',
    createdAt: at,
  });
  await factories.createChatMessage(agentPageId, {
    conversationId,
    userId,
    role: 'assistant',
    content: 'Done: I moved the launch review to Friday.',
    createdAt: new Date(at.getTime() + 1000),
  });
  return conversationId;
}

async function child(parentId: string, title: string) {
  const [row] = await db.select().from(pages).where(and(eq(pages.parentId, parentId), eq(pages.title, title), eq(pages.isTrashed, false)));
  return row ?? null;
}

describe('runDream', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('consolidates Agent Memory within policy, writes a private Dreams/<date> journal, keeps follow-ups and tracks usage as dream', { timeout: 20_000 }, async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    await talk(agent.id, user.id);

    const now = new Date('2026-12-01T08:10:00Z'); // 03:10 in New York
    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'scheduled' }, deps(fakeProvider(OUTPUT), now));

    expect(outcome.status).toBe('succeeded');
    if (outcome.status !== 'succeeded') return;

    const memory = await child(agent.id, MEMORY_PAGE_TITLE);
    expect(memory?.id).toBe(outcome.memoryPageId);
    expect(memory?.content).toContain('- Launch review moved to Friday');
    expect(memory?.content).toContain('- Pricing doc stays in Drafts');
    expect(memory?.content).not.toMatch(/peanut|Denver/);

    const folder = await child(agent.id, 'Dreams');
    expect(folder).toMatchObject({ type: 'FOLDER', isPrivate: true });
    const journal = await child(folder!.id, '2026-12-01');
    expect(journal).toMatchObject({ id: outcome.journalPageId, type: 'DOCUMENT', isPrivate: true, contentMode: 'markdown' });
    for (const heading of ['## What happened', '## Patterns noticed', '## Open threads', '## Follow-ups']) {
      expect(journal!.content).toContain(heading);
    }
    expect(journal!.content).toContain('You moved the launch review to Friday');

    const [row] = await db.select().from(agentDreams).where(eq(agentDreams.id, outcome.dreamId));
    expect(row).toMatchObject({
      status: 'succeeded',
      trigger: 'scheduled',
      userId: user.id,
      journalPageId: outcome.journalPageId,
      memoryPageId: outcome.memoryPageId,
      orgIds: [],
      error: null,
      usage: { provider: 'ollama', model: 'mock-dream', calls: 1, inputTokens: 1200, outputTokens: 300 },
    });
    expect(row.finishedAt).not.toBeNull();
    expect(row.followUps).toEqual([{ ...OUTPUT.followUps[0], wakeupId: expect.any(String), fireAt: expect.any(String) }]);

    // The pages went through the page service: activity entries, AI-generated, for the owner.
    const writes = await db.select().from(activityLogs).where(inArray(activityLogs.pageId, [outcome.journalPageId, outcome.memoryPageId!]));
    expect(writes.length).toBeGreaterThanOrEqual(2);
    expect(writes.every((entry) => entry.userId === user.id && entry.isAiGenerated)).toBe(true);

    // Usage is attributed to dreams (trackUsage settles asynchronously).
    await vi.waitFor(async () => {
      const logged = await db.select().from(aiUsageLogs).where(and(eq(aiUsageLogs.userId, user.id), eq(aiUsageLogs.source, 'dream')));
      expect(logged).toHaveLength(1);
    }, { timeout: 5000 });
  });

  it('rewrites an existing Agent Memory through the page-write path, keeping version history, and merges what it held', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    const memoryPage = await factories.createPage(drive.id, {
      parentId: agent.id, title: MEMORY_PAGE_TITLE, type: 'DOCUMENT', content: '- Releases ship on Thursdays', contentMode: 'markdown', revision: 0,
    });
    await talk(agent.id, user.id);

    const output: DreamOutput = {
      ...OUTPUT,
      memory: { sections: [{ heading: 'Conventions', entries: ['Releases ship on Thursdays', 'Launch review moved to Friday'] }] },
    };
    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(output)));

    expect(outcome).toMatchObject({ status: 'succeeded', memoryPageId: memoryPage.id });
    const [after] = await db.select().from(pages).where(eq(pages.id, memoryPage.id));
    expect(after.content).toBe('## Conventions\n\n- Releases ship on Thursdays\n- Launch review moved to Friday');
    expect(after.revision).toBe(1);
    const versions = await db.select().from(pageVersions).where(eq(pageVersions.pageId, memoryPage.id));
    expect(versions.length).toBeGreaterThanOrEqual(1);
    expect(versions.some((version) => version.source === 'pre_ai')).toBe(true);
  });

  it('records org provenance on the dream, and the journal and memory are withheld from a credential the org refuses', async () => {
    const user = await owner();
    const [org] = await db.insert(organizations).values({
      name: 'Northwind', slug: `nw-${createId()}`, ownerId: user.id, policies: { requireStrongSignIn: true },
    }).returning();
    created.orgs.push(org.id);
    await db.insert(orgMembers).values({ orgId: org.id, userId: user.id, role: 'OWNER' });
    const orgDrive = await factories.createDrive(user.id, { orgId: org.id, orgVisibility: 'OPEN' });
    const agent = await agentIn(orgDrive.id);
    await talk(agent.id, user.id);

    const calls: Parameters<ResolveDreamProvider>[] = [];
    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT, calls)));
    expect(outcome.status).toBe('succeeded');
    if (outcome.status !== 'succeeded') return;

    const [row] = await db.select().from(agentDreams).where(eq(agentDreams.id, outcome.dreamId));
    expect(row.orgIds).toEqual([org.id]);
    // BYOK (ADR 0009 I6): the key decision sees the org whose content the dream reads.
    expect(calls[0][2]).toMatchObject({ driveId: null, keyOnlyContent: { orgIds: [org.id] } });

    const derived = await getDerivedPageOrgIds([outcome.journalPageId, outcome.memoryPageId!]);
    expect(derived.get(outcome.journalPageId)).toEqual([org.id]);
    expect(derived.get(outcome.memoryPageId!)).toEqual([org.id]);

    const password = credentialActor(user.id, { authenticatedAtMs: Date.now(), assurance: 'single_factor' });
    const passkey = credentialActor(user.id, { authenticatedAtMs: Date.now(), assurance: 'user_verified_passkey' });
    expect(await canUserViewPage(password, outcome.journalPageId)).toBe(false);
    expect(await canUserViewPage(password, outcome.memoryPageId!)).toBe(false);
    expect(await canUserViewPage(passkey, outcome.journalPageId)).toBe(true);
  });

  it('sends temperature only to a model that supports it, so require_parameters routing cannot reject the dream', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const withTemp = await agentIn(drive.id);
    const withoutTemp = await agentIn(drive.id);
    await talk(withTemp.id, user.id);
    await talk(withoutTemp.id, user.id);
    const supported: Array<number | undefined> = [];
    const unsupported: Array<number | undefined> = [];

    const ok = await runDream({ agentPageId: withTemp.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT, [], [], { temperatures: supported })));
    // A reasoning model id that rejects temperature (model-capabilities static detection).
    const noTemp = await runDream(
      { agentPageId: withoutTemp.id, ownerId: user.id, trigger: 'manual' },
      deps(fakeProvider(OUTPUT, [], [], { modelName: 'deepseek-r1', temperatures: unsupported })),
    );

    expect([ok.status, noTemp.status]).toEqual(['succeeded', 'succeeded']);
    expect(supported).toEqual([0.3]);
    expect(unsupported).toEqual([undefined]);
  });

  it('runs one dream per agent at a time under real concurrent calls', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    await talk(agent.id, user.id);

    const results = await Promise.all([1, 2, 3].map(() =>
      runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT)))));

    expect(results.filter((result) => result.status === 'succeeded')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'skipped' && result.code === 'already_dreaming')).toHaveLength(2);
    const rows = await db.select().from(agentDreams).where(eq(agentDreams.agentPageId, agent.id));
    expect(rows).toHaveLength(1);
  });

  it('skips without spending when there is nothing new, and refuses an owner whose tier has no Memory before the model runs', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    const calls: Parameters<ResolveDreamProvider>[] = [];

    const quiet = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT, calls)));
    expect(quiet).toMatchObject({ status: 'skipped', code: 'nothing_new' });
    expect(calls).toHaveLength(0);

    const free = await owner('free');
    const freeDrive = await factories.createDrive(free.id);
    const freeAgent = await agentIn(freeDrive.id);
    await talk(freeAgent.id, free.id);
    const prompts: string[] = [];
    const refused = await runDream({ agentPageId: freeAgent.id, ownerId: free.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT, [], prompts)));
    expect(refused).toMatchObject({ status: 'skipped', code: 'credits', creditRefusal: 'tier_not_eligible' });
    expect(prompts).toHaveLength(0);
    expect(await child(freeAgent.id, MEMORY_PAGE_TITLE)).toBeNull();
  });

  it('only dreams for the owner of the agent\'s drive', async () => {
    const user = await owner();
    const other = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    await talk(agent.id, user.id);

    const outcome = await runDream({ agentPageId: agent.id, ownerId: other.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT)));
    expect(outcome).toMatchObject({ status: 'skipped', code: 'not_owner', dreamId: null });
  });

  it('on-prem with no local model, is skipped with a log entry and no model call', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id, { aiProvider: 'anthropic', aiModel: 'anthropic/claude-sonnet-5' });
    await talk(agent.id, user.id);
    const calls: Parameters<ResolveDreamProvider>[] = [];

    const outcome = await runDream(
      { agentPageId: agent.id, ownerId: user.id, trigger: 'manual' },
      { now: () => new Date(), resolveProvider: fakeProvider(OUTPUT, calls), onPrem: () => true },
    );
    expect(outcome).toMatchObject({ status: 'skipped', code: 'no_local_model' });
    expect(calls).toHaveLength(0);
  });
});

describe('provenance of what a dream writes (D-OW-62, review of PR #3072)', () => {
  afterEach(() => vi.restoreAllMocks());

  async function orgOwner(policies: Record<string, unknown>) {
    const user = await owner();
    const [org] = await db.insert(organizations).values({ name: 'Northwind', slug: `nw-${createId()}`, ownerId: user.id, policies }).returning();
    created.orgs.push(org.id);
    await db.insert(orgMembers).values({ orgId: org.id, userId: user.id, role: 'OWNER' });
    return { user, org };
  }

  it('a dream that fails after rewriting Agent Memory has already attributed the page to its orgs', async () => {
    const { user, org } = await orgOwner({ requireStrongSignIn: true });
    const orgDrive = await factories.createDrive(user.id, { orgId: org.id, orgVisibility: 'OPEN' });
    const agent = await agentIn(orgDrive.id);
    await talk(agent.id, user.id);

    // The journal's day page cannot be created (as when the page service refuses it).
    const realCreate = pageService.createPage.bind(pageService);
    vi.spyOn(pageService, 'createPage').mockImplementation(async (actor, params, options) => {
      if (/^\d{4}-\d{2}-\d{2}$/.test(params.title)) return { success: false, error: 'refused', status: 500 };
      return realCreate(actor, params, options);
    });

    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT)));
    expect(outcome.status).toBe('failed');

    const memory = await child(agent.id, MEMORY_PAGE_TITLE);
    expect(memory?.content).toContain('Launch review moved to Friday');
    const [row] = await db.select().from(agentDreams).where(eq(agentDreams.agentPageId, agent.id));
    expect(row).toMatchObject({ status: 'failed', memoryPageId: memory!.id, orgIds: [org.id] });
    expect((await getDerivedPageOrgIds([memory!.id])).get(memory!.id)).toEqual([org.id]);
    const password = credentialActor(user.id, { authenticatedAtMs: Date.now(), assurance: 'single_factor' });
    expect(await canUserViewPage(password, memory!.id)).toBe(false);
  });

  it('carries the orgs already in Agent Memory into the next dream\'s key decision and provenance', async () => {
    const { user, org } = await orgOwner({});
    const personal = await factories.createDrive(user.id);
    const agent = await agentIn(personal.id);
    const memoryPage = await factories.createPage(personal.id, {
      parentId: agent.id, title: MEMORY_PAGE_TITLE, type: 'DOCUMENT', content: '- Releases ship on Thursdays', contentMode: 'markdown', revision: 0,
    });
    // An earlier dream wrote Northwind content into this memory.
    await db.insert(agentDreams).values({
      agentPageId: agent.id, userId: user.id, trigger: 'scheduled', status: 'succeeded', memoryPageId: memoryPage.id, orgIds: [org.id],
      startedAt: new Date(Date.now() - 30 * HOUR), finishedAt: new Date(Date.now() - 30 * HOUR),
    });
    await talk(agent.id, user.id);

    const calls: Parameters<ResolveDreamProvider>[] = [];
    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT, calls)));
    expect(outcome.status).toBe('succeeded');
    if (outcome.status !== 'succeeded') return;
    expect(calls[0][2]).toMatchObject({ keyOnlyContent: { orgIds: [org.id] } });
    const [row] = await db.select().from(agentDreams).where(eq(agentDreams.id, outcome.dreamId));
    expect(row.orgIds).toEqual([org.id]);
    expect((await getDerivedPageOrgIds([outcome.journalPageId])).get(outcome.journalPageId)).toEqual([org.id]);
  });

  it('skips, leaving Agent Memory alone, when an org already in it no longer allows the dream model', async () => {
    const { user, org } = await orgOwner({ modelAllowlist: ['some/other-model'] });
    const personal = await factories.createDrive(user.id);
    const agent = await agentIn(personal.id);
    const memoryPage = await factories.createPage(personal.id, {
      parentId: agent.id, title: MEMORY_PAGE_TITLE, type: 'DOCUMENT', content: '- Releases ship on Thursdays', contentMode: 'markdown', revision: 0,
    });
    await db.insert(agentDreams).values({
      agentPageId: agent.id, userId: user.id, trigger: 'scheduled', status: 'succeeded', memoryPageId: memoryPage.id, orgIds: [org.id],
      startedAt: new Date(Date.now() - 30 * HOUR), finishedAt: new Date(Date.now() - 30 * HOUR),
    });
    await talk(agent.id, user.id);
    const calls: Parameters<ResolveDreamProvider>[] = [];

    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT, calls)));
    expect(outcome).toMatchObject({ status: 'skipped', code: 'model_not_allowed' });
    expect(calls).toHaveLength(0);
    const [after] = await db.select().from(pages).where(eq(pages.id, memoryPage.id));
    expect(after.content).toBe('- Releases ship on Thursdays');
  });

  it('shows a dream\'s follow-ups only to its owner, signed in as its orgs require', async () => {
    const { user, org } = await orgOwner({ requireStrongSignIn: true });
    const editor = await owner();
    const orgDrive = await factories.createDrive(user.id, { orgId: org.id, orgVisibility: 'OPEN' });
    const agent = await agentIn(orgDrive.id);
    await talk(agent.id, user.id);
    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT)));
    expect(outcome.status).toBe('succeeded');

    const passkey = credentialActor(user.id, { authenticatedAtMs: Date.now(), assurance: 'user_verified_passkey' });
    const password = credentialActor(user.id, { authenticatedAtMs: Date.now(), assurance: 'single_factor' });
    const someoneElse = credentialActor(editor.id, { authenticatedAtMs: Date.now(), assurance: 'user_verified_passkey' });

    expect((await recentDreams(agent.id, passkey))[0]).toMatchObject({ followUps: [expect.objectContaining({ topic: OUTPUT.followUps[0].topic })], followUpsWithheld: false });
    expect((await recentDreams(agent.id, password))[0]).toMatchObject({ followUps: [], followUpsWithheld: true });
    expect((await recentDreams(agent.id, someoneElse))[0]).toMatchObject({ followUps: [], followUpsWithheld: true });
  });
});

describe('second review round of #3072', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a scheduled dream for an agent whose owner turned dreaming off is skipped before anything is claimed', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id, { dreamEnabled: false });
    await talk(agent.id, user.id);
    const calls: Parameters<ResolveDreamProvider>[] = [];

    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'scheduled' }, deps(fakeProvider(OUTPUT, calls)));
    expect(outcome).toMatchObject({ status: 'skipped', code: 'not_enabled', dreamId: null });
    expect(calls).toHaveLength(0);
    expect(await db.select().from(agentDreams).where(eq(agentDreams.agentPageId, agent.id))).toHaveLength(0);
  });

  it('a dream that lost its claim while the model ran (reaped as stale) writes nothing and leaves its row as the reaper set it', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    await talk(agent.id, user.id);
    const reaped: ResolveDreamProvider = async (...args) => {
      const real = await fakeProvider(OUTPUT)(...args);
      if ('error' in real) return real;
      // While the model "runs", the reaper fails this dream's row.
      await db.update(agentDreams).set({ status: 'failed', error: 'reaped' }).where(and(eq(agentDreams.agentPageId, agent.id), eq(agentDreams.status, 'running')));
      return real;
    };

    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(reaped));
    expect(outcome.status).toBe('failed');
    expect(await child(agent.id, MEMORY_PAGE_TITLE)).toBeNull();
    expect(await child(agent.id, 'Dreams')).toBeNull();
    const [row] = await db.select().from(agentDreams).where(eq(agentDreams.agentPageId, agent.id));
    expect(row).toMatchObject({ status: 'failed', error: 'reaped', memoryPageId: null, journalPageId: null });
  });

  it('a live dream holds its agent for its whole run: another run is refused and cannot reap it, however old its row', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    await talk(agent.id, user.id);
    // An in-flight dream, paused in a write stage for hours: its row is running and its run still holds the lock.
    const [inFlight] = await db.insert(agentDreams).values({
      agentPageId: agent.id, userId: user.id, trigger: 'scheduled', status: 'running', startedAt: new Date(Date.now() - 3 * HOUR),
    }).returning();
    const live = new Client({ connectionString: process.env.DATABASE_URL });
    await live.connect();
    await live.query('SELECT pg_advisory_lock(hashtext($1))', [`agent-dream:${agent.id}`]);
    try {
      const calls: Parameters<ResolveDreamProvider>[] = [];
      const second = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT, calls)));
      expect(second).toMatchObject({ status: 'skipped', code: 'already_dreaming', dreamId: null });
      expect(calls).toHaveLength(0);
      const [row] = await db.select().from(agentDreams).where(eq(agentDreams.id, inFlight.id));
      expect(row.status).toBe('running');
    } finally {
      // The run's process dies: its connection, and with it the lock, go away.
      await live.end();
    }

    const next = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT)));
    expect(next.status).toBe('succeeded');
    const [reaped] = await db.select().from(agentDreams).where(eq(agentDreams.id, inFlight.id));
    expect(reaped.status).toBe('failed');
  });

  it('a rename between finding Agent Memory and writing it refuses the write', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    const memoryPage = await factories.createPage(drive.id, {
      parentId: agent.id, title: MEMORY_PAGE_TITLE, type: 'DOCUMENT', content: '- Releases ship on Thursdays', contentMode: 'markdown', revision: 0,
    });
    await talk(agent.id, user.id);
    const realUpdate = pageService.updatePage.bind(pageService);
    vi.spyOn(pageService, 'updatePage').mockImplementation(async (pageId, actor, updates, options) => {
      if (pageId === memoryPage.id && 'content' in updates) {
        // The owner renames the page in the instant between the dream finding it and writing it.
        await db.update(pages).set({ title: 'Old notes', revision: sql`${pages.revision} + 1` }).where(eq(pages.id, memoryPage.id));
      }
      return realUpdate(pageId, actor, updates, options);
    });

    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT)));
    expect(outcome.status).toBe('succeeded');
    const [after] = await db.select().from(pages).where(eq(pages.id, memoryPage.id));
    expect(after).toMatchObject({ title: 'Old notes', content: '- Releases ship on Thursdays' });
  });

  it('makes an existing shared Dreams/<date> page private before appending the dream to it', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    const folder = await factories.createPage(drive.id, { parentId: agent.id, title: 'Dreams', type: 'FOLDER', content: '', isPrivate: false });
    const day = await factories.createPage(drive.id, { parentId: folder.id, title: '2026-12-01', type: 'DOCUMENT', content: 'Earlier note', contentMode: 'markdown', isPrivate: false });
    await talk(agent.id, user.id, new Date('2026-11-30T22:00:00Z'));

    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT), new Date('2026-12-01T08:10:00Z')));
    expect(outcome).toMatchObject({ status: 'succeeded', journalPageId: day.id });
    const [afterDay] = await db.select().from(pages).where(eq(pages.id, day.id));
    const [afterFolder] = await db.select().from(pages).where(eq(pages.id, folder.id));
    expect(afterDay.isPrivate).toBe(true);
    expect(afterFolder.isPrivate).toBe(true);
    expect(afterDay.content).toContain('Earlier note');
    expect(afterDay.content).toContain('You moved the launch review to Friday');
  });

  it.each([
    ['renamed', { title: 'Agent Memory (old)' }],
    ['moved', { parentId: null }],
  ] as const)('an Agent Memory page %s during the dream is left alone, and no second memory page is created', async (_label, change) => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    const memoryPage = await factories.createPage(drive.id, {
      parentId: agent.id, title: MEMORY_PAGE_TITLE, type: 'DOCUMENT', content: '- Releases ship on Thursdays', contentMode: 'markdown', revision: 0,
    });
    await talk(agent.id, user.id);
    const moveDuringDream: ResolveDreamProvider = async (...args) => {
      await db.update(pages).set({ ...change, content: '- Owner edited this', revision: sql`${pages.revision} + 1` }).where(eq(pages.id, memoryPage.id));
      return fakeProvider(OUTPUT)(...args);
    };

    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(moveDuringDream));
    expect(outcome.status).toBe('succeeded');
    // No new Agent Memory was created under the agent.
    expect(await child(agent.id, MEMORY_PAGE_TITLE)).toBeNull();
    const [after] = await db.select().from(pages).where(eq(pages.id, memoryPage.id));
    expect(after.content).toBe('- Owner edited this');
  });

  it('a metadata-only change to Agent Memory during the dream does not discard its consolidation', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    const memoryPage = await factories.createPage(drive.id, {
      parentId: agent.id, title: MEMORY_PAGE_TITLE, type: 'DOCUMENT', content: '- Releases ship on Thursdays', contentMode: 'markdown', revision: 0,
    });
    await talk(agent.id, user.id);
    const metadataEdit: ResolveDreamProvider = async (...args) => {
      // While the dream runs, someone changes only the page's metadata (its revision moves; its content does not).
      await db.update(pages).set({ revision: sql`${pages.revision} + 1`, position: 42 }).where(eq(pages.id, memoryPage.id));
      return fakeProvider(OUTPUT)(...args);
    };

    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(metadataEdit));
    expect(outcome.status).toBe('succeeded');
    const [after] = await db.select().from(pages).where(eq(pages.id, memoryPage.id));
    expect(after.content).toContain('Launch review moved to Friday');
  });
});

describe('Agent Memory a dream wrote from org content, at turn time', () => {
  it('reaches a turn only on a model the contributing org allows, and never on the person\'s own key', async () => {
    const user = await owner();
    const [org] = await db.insert(organizations).values({
      name: 'Contoso', slug: `ct-${createId()}`, ownerId: user.id, policies: { modelAllowlist: ['allowed/model'] },
    }).returning();
    created.orgs.push(org.id);
    await db.insert(orgMembers).values({ orgId: org.id, userId: user.id, role: 'OWNER' });
    const personal = await factories.createDrive(user.id);
    const agent = await agentIn(personal.id);
    const memoryPage = await factories.createPage(personal.id, {
      parentId: agent.id, title: MEMORY_PAGE_TITLE, type: 'DOCUMENT', content: '- Contoso board meets Tuesdays', contentMode: 'markdown',
    });
    await db.insert(agentDreams).values({
      agentPageId: agent.id, userId: user.id, trigger: 'scheduled', status: 'succeeded', memoryPageId: memoryPage.id, orgIds: [org.id],
    });
    const actor = credentialActor(user.id, { authenticatedAtMs: Date.now(), assurance: 'user_verified_passkey' });

    expect(await getAgentMemoryContext(agent.id, actor, { modelKeySource: 'managed', model: { provider: 'openrouter', modelId: 'allowed/model' } }))
      .toContain('Contoso board meets Tuesdays');
    expect(await getAgentMemoryContext(agent.id, actor, { modelKeySource: 'managed', model: { provider: 'openrouter', modelId: 'refused/model' } }))
      .toBe('');
    expect(await getAgentMemoryContext(agent.id, actor, { modelKeySource: 'user_key', model: { provider: 'openrouter', modelId: 'allowed/model' } }))
      .toBe('');
    // A caller that does not name its model (voice) gets none of it.
    expect(await getAgentMemoryContext(agent.id, actor)).toBe('');
  });
});

describe('dream follow-ups become morning check-ins (SLP-3.5)', () => {
  it('a forced dream schedules one dream wakeup per follow-up at the owner\'s next 09:00, in a "Dream check-ins" conversation reused by the next dream', async () => {
    const user = await owner(); // America/New_York
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    await talk(agent.id, user.id, new Date('2026-11-30T22:00:00Z'));

    const twoFollowUps: DreamOutput = {
      ...OUTPUT,
      followUps: [
        OUTPUT.followUps[0],
        { topic: 'Check whether the pricing doc is still in Drafts', reason: 'You keep the pricing doc in Drafts' },
      ],
    };
    // 03:10 in New York on 1 Dec: the next 09:00 there is 14:00Z the same day.
    const night = new Date('2026-12-01T08:10:00Z');
    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'scheduled' }, deps(fakeProvider(twoFollowUps), night));
    expect(outcome.status).toBe('succeeded');
    if (outcome.status !== 'succeeded') return;

    const wakeups = await db.select().from(agentWakeups).where(eq(agentWakeups.agentPageId, agent.id));
    expect(wakeups).toHaveLength(2);
    for (const wakeup of wakeups) {
      expect(wakeup).toMatchObject({ userId: user.id, kind: 'at', status: 'pending', createdBy: 'dream', driveId: drive.id });
      expect(wakeup.fireAt?.toISOString()).toBe('2026-12-01T14:00:00.000Z');
      expect(wakeup.prompt).toContain('notify_user');
    }
    expect(wakeups.map((wakeup) => wakeup.prompt).join('\n')).toContain('Check whether the pricing doc is still in Drafts');

    const [row] = await db.select().from(agentDreams).where(eq(agentDreams.id, outcome.dreamId));
    const [checkIns] = await db.select().from(conversations).where(eq(conversations.id, row.checkInConversationId!));
    expect(checkIns).toMatchObject({ title: DREAM_CHECK_IN_TITLE, type: 'page', contextId: agent.id, userId: user.id, isActive: true });
    expect(new Set(wakeups.map((wakeup) => wakeup.conversationId))).toEqual(new Set([checkIns.id]));
    expect(row.followUps.map((followUp) => followUp.wakeupId).sort()).toEqual(wakeups.map((wakeup) => wakeup.id).sort());

    const journal = await db.select({ content: pages.content }).from(pages).where(eq(pages.id, outcome.journalPageId));
    expect(journal[0].content).toContain('Check-ins at 09:00 on 2026-12-01 in the "Dream check-ins" conversation');

    // The next night: new talk, a new dream, the same check-ins conversation, the next morning's 09:00.
    await talk(agent.id, user.id, new Date('2026-12-01T22:00:00Z'));
    const nextNight = new Date('2026-12-02T08:20:00Z');
    const second = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'scheduled' }, deps(fakeProvider(OUTPUT), nextNight));
    expect(second.status).toBe('succeeded');
    const all = await db.select().from(agentWakeups).where(eq(agentWakeups.agentPageId, agent.id));
    expect(all).toHaveLength(3);
    expect(new Set(all.map((wakeup) => wakeup.conversationId))).toEqual(new Set([checkIns.id]));
    expect(all.filter((wakeup) => wakeup.fireAt?.toISOString() === '2026-12-02T14:00:00.000Z')).toHaveLength(1);
    const titled = await db.select().from(conversations).where(and(eq(conversations.contextId, agent.id), eq(conversations.title, DREAM_CHECK_IN_TITLE)));
    expect(titled).toHaveLength(1);
  });

  it('schedules no check-in and creates no conversation when the dream proposes no follow-ups', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    await talk(agent.id, user.id);

    const outcome = await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider({ ...OUTPUT, followUps: [] })));
    expect(outcome.status).toBe('succeeded');
    expect(await db.select().from(agentWakeups).where(eq(agentWakeups.agentPageId, agent.id))).toHaveLength(0);
    const titled = await db.select().from(conversations).where(and(eq(conversations.contextId, agent.id), eq(conversations.title, DREAM_CHECK_IN_TITLE)));
    expect(titled).toHaveLength(0);
  });
});

describe('gatherDreamInputs', () => {
  it('names a page deleted for good only to a drive admin and the person who made the change', async () => {
    const [lead, user] = [await owner(), await owner()];
    const drive = await factories.createDrive(lead.id);
    await factories.createDriveMember(drive.id, user.id, { role: 'MEMBER', acceptedAt: new Date() });
    const agent = await agentIn(drive.id);
    for (const [userId, title] of [[lead.id, 'Lead page'], [user.id, 'Own page']]) {
      await db.insert(activityLogs).values({
        id: createId(), userId, operation: 'delete', resourceType: 'page', resourceId: createId(),
        resourceTitle: title, driveId: drive.id, pageId: null, timestamp: new Date(Date.now() - HOUR),
      });
    }
    const read = async (ownerId: string) => (await gatherDreamInputs({
      agent: { id: agent.id, title: agent.title, driveId: drive.id, userScopedAccess: false, builtinOwnerId: null },
      ownerId,
      since: new Date(Date.now() - 24 * HOUR),
      model: { provider: 'anthropic', modelId: 'anthropic/claude-sonnet-5' },
    })).activityText;
    expect(await read(user.id)).toContain('Own page');
    expect(await read(user.id)).not.toContain('Lead page');
    expect(await read(lead.id)).toContain('Lead page');
  });

  it('names an AI chat in the activity only when the owner may open the conversation', async () => {
    const user = await owner();
    const teammate = await owner();
    const drive = await factories.createDrive(user.id);
    await factories.createDriveMember(drive.id, teammate.id, { role: 'MEMBER', acceptedAt: new Date() });
    const agent = await agentIn(drive.id);
    for (const [name, userId, isShared] of [['own', user.id, false], ['shared', teammate.id, true], ['private', teammate.id, false]] as const) {
      const conversationId = createId();
      const messageId = createId();
      await db.insert(conversations).values({ id: conversationId, userId, type: 'page', contextId: agent.id, isShared });
      await db.insert(messages).values({ id: messageId, conversationId, userId, role: 'user', content: 'Hello' });
      for (const [resourceType, resourceId, operation] of [['message', messageId, 'message_update'], ['conversation', conversationId, 'conversation_undo']] as const) {
        await db.insert(activityLogs).values({
          id: createId(), userId, operation, resourceType, resourceId, resourceTitle: `${name} ${resourceType}`,
          driveId: drive.id, pageId: agent.id, timestamp: new Date(Date.now() - HOUR),
        });
      }
    }

    const { activityText, activityCount } = await gatherDreamInputs({
      agent: { id: agent.id, title: agent.title, driveId: drive.id, userScopedAccess: false, builtinOwnerId: null },
      ownerId: user.id,
      since: new Date(Date.now() - 24 * HOUR),
      model: { provider: 'anthropic', modelId: 'anthropic/claude-sonnet-5' },
    });

    for (const line of ['own message', 'own conversation', 'shared message', 'shared conversation']) expect(activityText).toContain(line);
    expect(activityText).not.toContain('private');
    expect(activityCount).toBe(4);
  });

  it('reads only the owner\'s conversations with this agent, summary first', async () => {
    const user = await owner();
    const teammate = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    const conversationId = await talk(agent.id, user.id);
    await factories.createChatMessage(agent.id, { userId: teammate.id, role: 'user', content: 'Teammate private note about salaries' });
    await db.execute(
      sql`INSERT INTO conversation_compactions (conversation_id, source, page_id, summary, compacted_up_to_created_at)
        VALUES (${conversationId}, 'page', ${agent.id}, 'Earlier you agreed the roadmap owner is Sam.', ${new Date(Date.now() - 10 * HOUR)})`,
    );

    const inputs = await gatherDreamInputs({
      agent: { id: agent.id, title: agent.title, driveId: drive.id, userScopedAccess: false, builtinOwnerId: null },
      ownerId: user.id,
      since: new Date(Date.now() - 24 * HOUR),
      model: { provider: 'anthropic', modelId: 'anthropic/claude-sonnet-5' },
    });

    expect(inputs.conversationCount).toBe(1);
    expect(inputs.conversationsText).toContain('Summary of earlier messages: Earlier you agreed the roadmap owner is Sam.');
    expect(inputs.conversationsText).toContain('move the launch review to Friday');
    expect(inputs.conversationsText).not.toContain('salaries');
  });

  it('reads a moved chat only from its move on, without the summary of what came before', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    const moved = await talk(agent.id, user.id, new Date(Date.now() - 6 * HOUR));
    await db.execute(
      sql`INSERT INTO conversation_compactions (conversation_id, source, page_id, summary, compacted_up_to_created_at)
        VALUES (${moved}, 'page', ${agent.id}, 'Earlier you agreed the roadmap owner is Sam.', ${new Date(Date.now() - HOUR)})`,
    );
    const gather = () => gatherDreamInputs({
      agent: { id: agent.id, title: agent.title, driveId: drive.id, userScopedAccess: false, builtinOwnerId: null },
      ownerId: user.id,
      since: new Date(Date.now() - 24 * HOUR),
      model: { provider: 'anthropic', modelId: 'anthropic/claude-sonnet-5' },
    });
    const lastActivity = async () => (await loadDreamCandidates()).find((c) => c.agentPageId === agent.id)?.lastAgentActivityAt ?? null;
    expect(await gather()).toMatchObject({ conversationCount: 1 });
    expect(await lastActivity()).not.toBeNull();

    await db.insert(conversationMoves).values({
      conversationId: moved, userId: user.id, targetPageId: agent.id, previousIsShared: false, runId: 'run',
      movedAt: new Date(Date.now() - 4 * HOUR),
    });
    expect(await gather()).toMatchObject({ conversationCount: 0, conversationsText: '' });
    expect(await lastActivity()).toBeNull();

    const at = new Date(Date.now() - 2 * HOUR);
    await factories.createChatMessage(agent.id, { conversationId: moved, userId: user.id, role: 'user', content: 'Book the room for Monday.', createdAt: at });
    const since = await gather();
    expect(since).toMatchObject({ conversationCount: 1, messageCount: 1 });
    expect(since.conversationsText).toContain('Book the room for Monday.');
    expect(since.conversationsText).not.toContain('Summary of earlier messages');
    expect((await lastActivity())?.getTime()).toBe(at.getTime());

    // A chat that was not moved, beside it, still brings its summary.
    const other = await talk(agent.id, user.id, new Date(Date.now() - 6 * HOUR));
    await db.execute(
      sql`INSERT INTO conversation_compactions (conversation_id, source, page_id, summary, compacted_up_to_created_at)
        VALUES (${other}, 'page', ${agent.id}, 'You agreed to order new chairs.', ${new Date(Date.now() - 5 * HOUR)})`,
    );
    const both = await gather();
    expect(both.conversationCount).toBe(2);
    expect(both.conversationsText).toContain('You agreed to order new chairs.');
    expect(both.conversationsText).toContain('Book the room for Monday.');
    expect(both.conversationsText).not.toContain('Earlier you agreed the roadmap owner is Sam.');
  });

  it('for Imago, leaves out activity in the drives the owner keeps Imago out of', async () => {
    const user = await owner();
    const home = await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });
    const provisioned = await db.transaction((tx) => provisionImagoAgentsInTransaction(tx as never, user.id, home.id));
    const imagoId = provisioned.agents.imago;
    const open = await factories.createDrive(user.id);
    const closed = await factories.createDrive(user.id);
    await storeImagoDriveChoice(db, user.id, closed.id, false);
    const openPage = await factories.createPage(open.id, { title: 'Open roadmap' });
    const closedPage = await factories.createPage(closed.id, { title: 'Secret acquisition plan' });
    for (const page of [openPage, closedPage]) {
      await db.insert(activityLogs).values({
        id: createId(), userId: user.id, operation: 'update', resourceType: 'page', resourceId: page.id,
        resourceTitle: page.title, driveId: page.driveId, pageId: page.id, timestamp: new Date(Date.now() - HOUR),
      });
    }

    const inputs = await gatherDreamInputs({
      agent: { id: imagoId, title: 'Imago', driveId: home.id, userScopedAccess: true, builtinOwnerId: user.id },
      ownerId: user.id,
      since: new Date(Date.now() - 24 * HOUR),
      model: { provider: 'anthropic', modelId: 'anthropic/claude-sonnet-5' },
    });

    expect(inputs.activityText).toContain('Open roadmap');
    expect(inputs.activityText).not.toContain('Secret acquisition plan');
  });

  it('reads the chats of an agent with its owner\'s reach only when every org the owner is in allows the model, and counts all of them for the key', async () => {
    const user = await owner();
    const home = await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });
    const { agents } = await db.transaction((tx) => provisionImagoAgentsInTransaction(tx as never, user.id, home.id));
    const [org] = await db.insert(organizations).values({ name: 'Fabrikam', slug: `fb-${createId()}`, ownerId: user.id, policies: {} }).returning();
    created.orgs.push(org.id);
    await db.insert(orgMembers).values({ orgId: org.id, userId: user.id, role: 'OWNER' });
    await factories.createDrive(user.id, { orgId: org.id, orgVisibility: 'OPEN' });
    const plain = await agentIn(home.id);
    await talk(agents.imago, user.id);
    await talk(plain.id, user.id);
    const gather = (id: string, builtinOwnerId: string | null, userScopedAccess = builtinOwnerId !== null) => gatherDreamInputs({
      agent: { id, title: 'x', driveId: home.id, userScopedAccess, builtinOwnerId },
      ownerId: user.id,
      since: new Date(Date.now() - 24 * HOUR),
      model: { provider: 'anthropic', modelId: 'anthropic/claude-sonnet-5' },
    });

    expect(await gather(agents.imago, user.id)).toMatchObject({ conversationCount: 1, orgIds: [], keyContentOrgIds: [org.id] });
    expect(await gather(plain.id, null)).toMatchObject({ conversationCount: 1, orgIds: [], keyContentOrgIds: [] });
    expect(await gather(plain.id, null, true)).toMatchObject({ conversationCount: 1, orgIds: [], keyContentOrgIds: [org.id] });

    await db.update(organizations).set({ policies: { modelAllowlist: ['some/other-model'] } }).where(eq(organizations.id, org.id));
    expect(await gather(agents.imago, user.id)).toMatchObject({ conversationCount: 0, conversationsText: '', keyContentOrgIds: [] });
    expect(await gather(plain.id, null)).toMatchObject({ conversationCount: 1 });
    expect(await gather(plain.id, null, true)).toMatchObject({ conversationCount: 0, conversationsText: '', keyContentOrgIds: [] });
  });

  it('names a message the owner did not write as automated', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    const conversationId = createId();
    await db.insert(conversations).values({ id: conversationId, userId: user.id, type: 'page', contextId: agent.id });
    await db.insert(messages).values([
      { id: createId(), conversationId, userId: user.id, role: 'user', content: 'typed-by-owner' },
      { id: createId(), conversationId, userId: user.id, role: 'user', content: 'sent-by-agent', source: 'agent' },
    ]);

    const { conversationsText } = await gatherDreamInputs({
      agent: { id: agent.id, title: 'x', driveId: drive.id, userScopedAccess: false, builtinOwnerId: null },
      ownerId: user.id,
      since: new Date(Date.now() - 24 * HOUR),
      model: { provider: 'anthropic', modelId: 'anthropic/claude-sonnet-5' },
    });

    expect(conversationsText).toMatch(/ user\]: typed-by-owner/);
    expect(conversationsText).toMatch(/ automated message\]: sent-by-agent/);
  });

  it('leaves out a drive whose org does not allow the dream\'s model (POL-8)', async () => {
    const user = await owner();
    const [org] = await db.insert(organizations).values({
      name: 'Contoso', slug: `ct-${createId()}`, ownerId: user.id, policies: { modelAllowlist: ['some/other-model'] },
    }).returning();
    created.orgs.push(org.id);
    await db.insert(orgMembers).values({ orgId: org.id, userId: user.id, role: 'OWNER' });
    const orgDrive = await factories.createDrive(user.id, { orgId: org.id, orgVisibility: 'OPEN' });
    const personal = await factories.createDrive(user.id);
    const agent = await agentIn(personal.id, { userScopedAccess: true });
    for (const [driveId, title] of [[orgDrive.id, 'Contoso board deck'], [personal.id, 'Personal notes']] as const) {
      const page = await factories.createPage(driveId, { title });
      await db.insert(activityLogs).values({
        id: createId(), userId: user.id, operation: 'update', resourceType: 'page', resourceId: page.id,
        resourceTitle: title, driveId, pageId: page.id, timestamp: new Date(Date.now() - HOUR),
      });
    }

    const inputs = await gatherDreamInputs({
      agent: { id: agent.id, title: agent.title, driveId: personal.id, userScopedAccess: true, builtinOwnerId: null },
      ownerId: user.id,
      since: new Date(Date.now() - 24 * HOUR),
      model: { provider: 'anthropic', modelId: 'anthropic/claude-sonnet-5' },
    });

    expect(inputs.activityText).toContain('Personal notes');
    expect(inputs.activityText).not.toContain('Contoso board deck');
    expect(inputs.orgIds).not.toContain(org.id);
  });
});

describe('loadDreamCandidates and the Dream now allowance', () => {
  it('reads each dream-enabled agent with its owner\'s activity, and counts manual dreams that spent', async () => {
    const user = await owner();
    const drive = await factories.createDrive(user.id);
    const agent = await agentIn(drive.id);
    const off = await agentIn(drive.id, { dreamEnabled: false });
    const at = new Date(Date.now() - 6 * HOUR);
    await talk(agent.id, user.id, at);

    const candidates = await loadDreamCandidates();
    const mine = candidates.find((c) => c.agentPageId === agent.id);
    expect(mine).toMatchObject({ ownerId: user.id, timezone: 'America/New_York', memoryAvailable: true, lastDreamStartedAt: null });
    expect(mine?.lastAgentActivityAt?.getTime()).toBe(at.getTime());
    expect(candidates.some((c) => c.agentPageId === off.id)).toBe(false);

    await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT)));
    await runDream({ agentPageId: agent.id, ownerId: user.id, trigger: 'manual' }, deps(fakeProvider(OUTPUT))); // nothing new: skipped
    expect(await manualDreamsInLastDay(agent.id, new Date())).toBe(1);

    const after = (await loadDreamCandidates()).find((c) => c.agentPageId === agent.id);
    expect(after?.lastSucceededDreamStartedAt).not.toBeNull();
  });
});
