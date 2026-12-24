import { describe, it, expect, beforeEach } from 'vitest';
import type { Tool } from 'ai';
import {
  createCallableToolManagementTools,
  type CallableToolAccess,
  type CallableToolRecord,
  type CallableToolSourcePage,
  type CallableToolStore,
  type CallableToolVersionRecord,
  type NewCallableToolVersion,
} from '../callable-tool-tools';
import type { ToolExecutionContext } from '../../core/types';

const SCHEMA = {
  type: 'object',
  properties: { csvPath: { type: 'string', description: 'CSV to dedupe' } },
  required: ['csvPath'],
};

function fakeStore(pages: CallableToolSourcePage[]) {
  const tools = new Map<string, CallableToolRecord>();
  const versions = new Map<string, (CallableToolVersionRecord & { publishedById: string })[]>();
  let nextId = 1;
  const pushVersion = (toolId: string, version: number, v: NewCallableToolVersion) => {
    const list = versions.get(toolId) ?? [];
    list.push({ ...v, version, createdAt: new Date('2026-12-16T00:00:00Z') });
    versions.set(toolId, list);
  };
  const store: CallableToolStore = {
    findTool: async (id) => tools.get(id) ?? null,
    nameTaken: async (scope, name) =>
      [...tools.values()].some((t) => t.name === name && t.userId === scope.userId && t.driveId === scope.driveId),
    createTool: async (input, version) => {
      const id = `tl_${nextId++}`;
      const record: CallableToolRecord = {
        id, userId: input.userId, driveId: input.driveId, name: input.name, description: input.description,
        sourcePageId: input.sourcePageId, environmentId: input.environmentId, timeoutMs: input.timeoutMs, accounts: input.accounts,
        currentVersion: 1, enabled: true, runCount: 0, failureCount: 0, lastRunAt: null, lastError: null,
      };
      tools.set(id, record);
      pushVersion(id, 1, version);
      return record;
    },
    publishVersion: async (toolId, version, patch, basedOn) => {
      if ((tools.get(toolId) as CallableToolRecord).currentVersion !== basedOn) {
        throw new Error('This tool changed while you were publishing; check list_tools and try again');
      }
      const next = Math.max(...(versions.get(toolId) ?? []).map((v) => v.version)) + 1;
      pushVersion(toolId, next, version);
      const updated = { ...(tools.get(toolId) as CallableToolRecord), ...patch, currentVersion: next };
      tools.set(toolId, updated);
      return { tool: updated, version: next };
    },
    updateTool: async (id, patch) => {
      const updated = { ...(tools.get(id) as CallableToolRecord), ...patch };
      tools.set(id, updated);
      return updated;
    },
    deleteTool: async (id) => {
      tools.delete(id);
      versions.delete(id);
    },
    findVersion: async (toolId, version) => (versions.get(toolId) ?? []).find((v) => v.version === version) ?? null,
    listVersions: async (toolId) => versions.get(toolId) ?? [],
    listTools: async ({ userId, driveIds }) =>
      [...tools.values()].filter((t) => t.userId === userId || (t.driveId !== null && driveIds.includes(t.driveId))),
    loadSourcePage: async (pageId) => pages.find((p) => p.id === pageId) ?? null,
  };
  return { store, tools, versions };
}

const page = (overrides: Partial<CallableToolSourcePage> = {}): CallableToolSourcePage => ({
  id: 'pg_code',
  driveId: 'drv_1',
  title: 'dedupe_leads.py',
  type: 'CODE',
  content: 'import json,sys\nprint(json.dumps({"ok": True}))',
  isTrashed: false,
  ...overrides,
});

interface Setup {
  pages?: CallableToolSourcePage[];
  admins?: string[];
  members?: string[];
  viewable?: string[];
  denied?: string[];
}

function setup({ pages = [page()], admins = ['drv_1'], members = ['drv_1'], viewable, denied = [] }: Setup = {}) {
  const fake = fakeStore(pages);
  const access: CallableToolAccess = {
    canViewPage: async (_ctx, pageId) => (viewable ?? pages.map((p) => p.id)).includes(pageId),
    canManageDrive: async (_ctx, driveId) => admins.includes(driveId),
    driveDenied: async (_ctx, driveId) => denied.includes(driveId),
    memberDriveIds: async () => members,
  };
  const tools = createCallableToolManagementTools({ store: fake.store, access, hashCode: (c) => `sha:${c.length}` });
  return { ...fake, records: fake.tools, tools };
}

const ctx = (userId = 'usr_1') => ({ experimental_context: { userId } as ToolExecutionContext, toolCallId: 't', messages: [] });

async function run(t: Tool, input: unknown, userId?: string) {
  return (t.execute as (i: unknown, o: unknown) => Promise<Record<string, unknown>>)(input, ctx(userId));
}

describe('create_tool', () => {
  let s: ReturnType<typeof setup>;
  beforeEach(() => {
    s = setup();
  });

  it('snapshots the CODE page as v1 of a personal tool and tells the agent how to call it', async () => {
    const result = await run(s.tools.create_tool, {
      name: 'dedupe_leads', description: 'Dedupe a leads CSV by email', sourcePageId: 'pg_code', inputSchema: SCHEMA,
    });
    expect(result).toMatchObject({
      success: true, callAs: 'tool__dedupe_leads', version: 1, scope: 'user', sourcePageId: 'pg_code',
    });
    const [version] = s.versions.get(result.toolId as string) ?? [];
    expect(version).toMatchObject({ version: 1, runtime: 'python', code: page().content, inputSchema: SCHEMA, publishedById: 'usr_1' });
  });

  it('clamps a timeout to the sandbox maximum before saving it (an int4 column cannot hold 2^31)', async () => {
    const result = await run(s.tools.create_tool, {
      name: 'slow_job', description: 'Slow', sourcePageId: 'pg_code', inputSchema: SCHEMA, timeoutMs: 2147483648,
    });
    expect(result).toMatchObject({ success: true });
    expect(s.records.get(result.toolId as string)?.timeoutMs).toBe(200_000);
    const updated = await run(s.tools.update_tool, { toolId: result.toolId, timeoutMs: 2147483648 });
    expect(updated).toMatchObject({ success: true });
    expect(s.records.get(result.toolId as string)?.timeoutMs).toBe(200_000);
    await run(s.tools.update_tool, { toolId: result.toolId, timeoutMs: null });
    expect(s.records.get(result.toolId as string)?.timeoutMs).toBeNull();
  });

  it('saves the accounts its script calls through the relay, shown by list_tools', async () => {
    const result = await run(s.tools.create_tool, {
      name: 'billing_report', description: 'Report', sourcePageId: 'pg_code', inputSchema: SCHEMA, accounts: ['acct_billing'],
    });
    expect(result).toMatchObject({ success: true, accounts: ['acct_billing'] });
    expect(s.records.get(result.toolId as string)?.accounts).toEqual(['acct_billing']);
    const plain = await run(s.tools.create_tool, { name: 'plain', description: 'x', sourcePageId: 'pg_code', inputSchema: SCHEMA });
    expect(s.records.get(plain.toolId as string)?.accounts).toBeNull();
  });

  it('refuses an empty, oversized or duplicated accounts list', async () => {
    const base = { name: 'a', description: 'x', sourcePageId: 'pg_code', inputSchema: SCHEMA };
    await expect(run(s.tools.create_tool, { ...base, accounts: [] })).rejects.toThrow(/at least one/);
    await expect(run(s.tools.create_tool, { ...base, accounts: ['a', 'b', 'c', 'd', 'e', 'f'] })).rejects.toThrow(/at most 5/);
    await expect(run(s.tools.create_tool, { ...base, accounts: ['a', 'a'] })).rejects.toThrow(/twice/);
  });

  it('points a script with a literal key at the account relay instead', async () => {
    s = setup({ pages: [page({ content: 'KEY = "sk_live_' + 'a'.repeat(24) + '"' })] });
    await expect(run(s.tools.create_tool, { name: 'a', description: 'x', sourcePageId: 'pg_code', inputSchema: SCHEMA }))
      .rejects.toThrow(/PAGESPACE_ACCOUNTS_URL/);
  });

  it('rejects a bad name, a bad schema, and a duplicate name in the same scope', async () => {
    await expect(run(s.tools.create_tool, { name: 'Dedupe', description: 'x', sourcePageId: 'pg_code', inputSchema: SCHEMA }))
      .rejects.toThrow(/snake_case/);
    await expect(run(s.tools.create_tool, { name: 'dedupe', description: 'x', sourcePageId: 'pg_code', inputSchema: { type: 'array' } }))
      .rejects.toThrow(/type "object"/);
    await run(s.tools.create_tool, { name: 'dedupe', description: 'x', sourcePageId: 'pg_code', inputSchema: SCHEMA });
    await expect(run(s.tools.create_tool, { name: 'dedupe', description: 'x', sourcePageId: 'pg_code', inputSchema: SCHEMA }))
      .rejects.toThrow(/already exists/);
  });

  it('refuses a source that is not a CODE page, is trashed, or is not visible', async () => {
    s = setup({ pages: [page({ id: 'pg_doc', type: 'DOCUMENT' }), page({ id: 'pg_trash', isTrashed: true }), page({ id: 'pg_hidden' })], viewable: ['pg_doc', 'pg_trash'] });
    await expect(run(s.tools.create_tool, { name: 'a', description: 'x', sourcePageId: 'pg_doc', inputSchema: SCHEMA })).rejects.toThrow(/CODE page/);
    await expect(run(s.tools.create_tool, { name: 'a', description: 'x', sourcePageId: 'pg_trash', inputSchema: SCHEMA })).rejects.toThrow(/trash/);
    await expect(run(s.tools.create_tool, { name: 'a', description: 'x', sourcePageId: 'pg_hidden', inputSchema: SCHEMA })).rejects.toThrow(/not found/);
  });

  it('needs a runtime it can infer or one passed explicitly', async () => {
    s = setup({ pages: [page({ title: 'Lead deduper' })] });
    await expect(run(s.tools.create_tool, { name: 'a', description: 'x', sourcePageId: 'pg_code', inputSchema: SCHEMA })).rejects.toThrow(/runtime/);
    const ok = await run(s.tools.create_tool, { name: 'a', description: 'x', sourcePageId: 'pg_code', inputSchema: SCHEMA, runtime: 'python' });
    expect(ok.success).toBe(true);
  });

  it('refuses code with a literal secret, so a key is never published to a drive', async () => {
    s = setup({ pages: [page({ content: 'TOKEN = "ghp_' + 'a'.repeat(36) + '"' })] });
    await expect(run(s.tools.create_tool, { name: 'a', description: 'x', sourcePageId: 'pg_code', inputSchema: SCHEMA })).rejects.toThrow(/GitHub token/);
  });

  it('lets only a drive owner or admin create a drive tool, from a page in that drive', async () => {
    s = setup({ admins: [], pages: [page(), page({ id: 'pg_other', driveId: 'drv_2' })] });
    await expect(run(s.tools.create_tool, { name: 'a', description: 'x', sourcePageId: 'pg_code', inputSchema: SCHEMA, driveId: 'drv_1' }))
      .rejects.toThrow(/owner or admins/);
    s = setup({ admins: ['drv_1'], pages: [page(), page({ id: 'pg_other', driveId: 'drv_2' })] });
    await expect(run(s.tools.create_tool, { name: 'a', description: 'x', sourcePageId: 'pg_other', inputSchema: SCHEMA, driveId: 'drv_1' }))
      .rejects.toThrow(/same drive/);
    const ok = await run(s.tools.create_tool, { name: 'a', description: 'x', sourcePageId: 'pg_code', inputSchema: SCHEMA, driveId: 'drv_1' });
    expect(ok).toMatchObject({ scope: 'drive', driveId: 'drv_1' });
  });

  it('treats a drive the actor is kept out of as not found', async () => {
    s = setup({ denied: ['drv_1'] });
    await expect(run(s.tools.create_tool, { name: 'a', description: 'x', sourcePageId: 'pg_code', inputSchema: SCHEMA, driveId: 'drv_1' }))
      .rejects.toThrow(/Drive not found/);
  });
});

describe('update_tool', () => {
  async function created(s: ReturnType<typeof setup>, driveId?: string) {
    const result = await run(s.tools.create_tool, {
      name: 'dedupe_leads', description: 'Dedupe', sourcePageId: 'pg_code', inputSchema: SCHEMA, ...(driveId && { driveId }),
    });
    return result.toolId as string;
  }

  it('republish snapshots the edited page as the next version, keeping the schema', async () => {
    const pages = [page()];
    const s = setup({ pages });
    const toolId = await created(s);
    pages[0] = page({ content: 'print("v2")' });
    const result = await run(s.tools.update_tool, { toolId, republish: true });
    expect(result).toMatchObject({ success: true, version: 2 });
    const v2 = (s.versions.get(toolId) ?? [])[1];
    expect(v2).toMatchObject({ version: 2, code: 'print("v2")', inputSchema: SCHEMA, runtime: 'python' });
  });

  it('refuses a publish whose inherited schema was replaced concurrently, instead of overwriting it', async () => {
    const pages = [page()];
    const s = setup({ pages });
    const toolId = await created(s);
    const findVersion = s.store.findVersion;
    // Another publish lands between this request reading v1 and committing.
    s.store.findVersion = async (id, v) => {
      const found = await findVersion(id, v);
      const rec = s.records.get(id) as CallableToolRecord;
      s.records.set(id, { ...rec, currentVersion: 2 });
      return found;
    };
    await expect(run(s.tools.update_tool, { toolId, republish: true })).rejects.toThrow(/changed while you were publishing/);
  });

  it('editing the page alone does not change what runs', async () => {
    const pages = [page()];
    const s = setup({ pages });
    const toolId = await created(s);
    pages[0] = page({ content: 'print("tampered")' });
    expect(s.tools && s.versions.get(toolId)?.length).toBe(1);
    expect(s.versions.get(toolId)?.[0].code).toBe(page().content);
  });

  it('rolls back to an earlier version and refuses one that does not exist', async () => {
    const pages = [page()];
    const s = setup({ pages });
    const toolId = await created(s);
    pages[0] = page({ content: 'print("v2")' });
    await run(s.tools.update_tool, { toolId, republish: true });
    const back = await run(s.tools.update_tool, { toolId, rollbackToVersion: 1 });
    expect(back).toMatchObject({ version: 1 });
    await expect(run(s.tools.update_tool, { toolId, rollbackToVersion: 9 })).rejects.toThrow(/does not exist/);
    await expect(run(s.tools.update_tool, { toolId, republish: true, rollbackToVersion: 1 })).rejects.toThrow(/cannot be combined/);
  });

  it('changes or clears the declared accounts in place, without a new version', async () => {
    const s = setup();
    const toolId = await created(s);
    const set = await run(s.tools.update_tool, { toolId, accounts: ['acct_billing'] });
    expect(set).toMatchObject({ success: true, version: 1, accounts: ['acct_billing'] });
    await expect(run(s.tools.update_tool, { toolId, accounts: [] })).rejects.toThrow(/at least one/);
    await run(s.tools.update_tool, { toolId, accounts: null });
    expect(s.records.get(toolId)?.accounts).toBeNull();
  });

  it('refuses an empty update', async () => {
    const s = setup();
    const toolId = await created(s);
    await expect(run(s.tools.update_tool, { toolId })).rejects.toThrow(/Nothing to change/);
  });

  it('hides another user\'s personal tool and stops a drive member who is not an admin', async () => {
    const s = setup();
    const personal = await created(s);
    await expect(run(s.tools.update_tool, { toolId: personal, enabled: false }, 'usr_2')).rejects.toThrow('Tool not found');

    const drive = setup({ admins: ['drv_1'] });
    const driveTool = await created(drive, 'drv_1');
    const asMember = createCallableToolManagementTools({
      store: drive.store,
      access: {
        canViewPage: async () => true,
        canManageDrive: async () => false,
        driveDenied: async () => false,
        memberDriveIds: async () => ['drv_1'],
      },
      hashCode: () => 'h',
    });
    await expect(run(asMember.update_tool, { toolId: driveTool, republish: true }, 'usr_2')).rejects.toThrow(/owner or admins/);
  });
});

describe('delete_tool and list_tools', () => {
  it('lists personal and member-drive tools with health, and shows version history for one tool', async () => {
    const s = setup();
    const created = await run(s.tools.create_tool, { name: 'dedupe_leads', description: 'Dedupe', sourcePageId: 'pg_code', inputSchema: SCHEMA });
    const list = await run(s.tools.list_tools, {});
    expect(list).toMatchObject({ total: 1, tools: [{ callAs: 'tool__dedupe_leads', runs: 0, failures: 0, lastError: null }] });
    const one = await run(s.tools.list_tools, { toolId: created.toolId });
    expect(one).toMatchObject({ versions: [{ version: 1, runtime: 'python', current: true }] });
    await expect(run(s.tools.list_tools, { toolId: created.toolId }, 'usr_2')).rejects.toThrow('Tool not found');
  });

  it('deletes a tool the caller manages', async () => {
    const s = setup();
    const created = await run(s.tools.create_tool, { name: 'dedupe_leads', description: 'Dedupe', sourcePageId: 'pg_code', inputSchema: SCHEMA });
    await run(s.tools.delete_tool, { toolId: created.toolId });
    expect(s.tools && (await run(s.tools.list_tools, {})).total).toBe(0);
  });
});
