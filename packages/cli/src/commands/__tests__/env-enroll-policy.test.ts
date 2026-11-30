/**
 * `pagespace env enroll` scaffolds the machine policy with `principals:
 * [<ownerId>]` (D-6, invariant 13 — defence in depth: the machine refuses
 * everyone but its owner even if the server is wrong). An existing policy that
 * names the owner is never overwritten. One that does NOT name the owner can
 * only refuse them, so it is moved aside (backed up, never deleted) and replaced.
 */
import { describe, expect, it, vi } from 'vitest';
import { createEnvEnrollHandler, type EnvEnrollHandlerDeps } from '../env.js';
import { createEnvPolicyHandler } from '../env/policy.js';
import type { HandlerContext } from '../../handler-context.js';
import { parseArgv } from '../../argv/parse.js';
import { EXIT_SUCCESS } from '../../exit-codes.js';
import type { CredentialStore } from '../../credentials/store.js';
import type { HostCredential } from '../../credentials/serialize.js';
import type { OpenedPolicyFile } from '../../env-bridge/policy.js';

const HOME = '/home/me';
const CWD = '/home/me/code/project';
const OWNER = 'usr_owner';

function sink() {
  const lines: string[] = [];
  return { lines, write: (chunk: string) => void lines.push(chunk), text: () => lines.join('') };
}

function ctx(env: Record<string, string> = {}) {
  const out = sink();
  const err = sink();
  return { ctx: { stdout: out, stderr: err, env, isTTY: false } as unknown as HandlerContext, out, err };
}

function intent(argv: string[]) {
  const parsed = parseArgv(argv);
  if (parsed.kind !== 'command') throw new Error(parsed.message);
  return { ...parsed, args: parsed.args.slice(2) };
}

function memoryStore(): CredentialStore {
  const hosts = new Map<string, HostCredential>();
  return {
    async get(host, profile) {
      return hosts.get(`${host}|${profile ?? ''}`) ?? null;
    },
    async set(host, credential, profile) {
      hosts.set(`${host}|${profile ?? ''}`, credential);
    },
    async delete(host, profile) {
      hosts.delete(`${host}|${profile ?? ''}`);
    },
    async list() {
      return [];
    },
  };
}

const ENROLLED = { enrollmentId: 'enr_1', envId: 'env_1', serverKeyId: 'k1', serverPublicKey: 'U0VSVkVS', ownerId: OWNER, serverPolicy: { ops: ['fs_read', 'fs_write'], checkpoint: false } };

function deps(over: Partial<EnvEnrollHandlerDeps> & { existing?: OpenedPolicyFile | null; response?: Record<string, unknown> } = {}) {
  const { existing = null, response = ENROLLED, ...rest } = over;
  const writes: Array<{ path: string; content: string }> = [];
  const movedAside: Array<{ path: string; backupPath: string }> = [];
  const handler = createEnvEnrollHandler({
    createCredentialStore: memoryStore,
    generateKeypair: () => ({ publicKey: 'PUB', privateKey: 'PRIV' }),
    fetch: (async () => new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof globalThis.fetch,
    now: () => 1_700_000_000_000,
    homedir: HOME,
    cwd: () => CWD,
    openPolicy: () => existing,
    writePolicyFile: async (path, content) => {
      writes.push({ path, content });
    },
    moveAsidePolicyFile: async (path, backupPath) => {
      movedAside.push({ path, backupPath });
    },
    ...rest,
  });
  return { handler, writes, movedAside };
}

const enroll = (d: ReturnType<typeof deps>, c: ReturnType<typeof ctx>) => d.handler(c.ctx, intent(['env', 'enroll', 'enr_1', 'CODE', '--host', 'https://ps.test']));

describe('pagespace env enroll — scaffolds the policy with the OWNER as its only principal (D-6)', () => {
  it('given no policy file, should write ~/.pagespace/env-policy.json with principals [ownerId], mode ask, no pre-approved ops, and the current directory as the only root — and say so', async () => {
    const d = deps();
    const c = ctx();
    expect(await enroll(d, c)).toBe(EXIT_SUCCESS);
    expect(d.writes).toHaveLength(1);
    expect(d.writes[0]!.path).toBe(`${HOME}/.pagespace/env-policy.json`);
    const policy = JSON.parse(d.writes[0]!.content) as Record<string, unknown>;
    expect(policy).toEqual({ mode: 'ask', principals: [OWNER], ops: ['fs_read', 'fs_write'], roots: [CWD], envAllowlist: [] });
    expect(c.out.text()).toContain(`${HOME}/.pagespace/env-policy.json`);
    expect(c.out.text()).toContain(OWNER);
  });

  it('given PAGESPACE_ENV_POLICY, should scaffold at THAT path', async () => {
    const d = deps();
    const c = ctx({ PAGESPACE_ENV_POLICY: '/etc/ps/policy.json' });
    expect(await enroll(d, c)).toBe(EXIT_SUCCESS);
    expect(d.writes[0]!.path).toBe('/etc/ps/policy.json');
  });

  it('given an EXISTING policy file, should never overwrite it — the owner\'s file is the owner\'s — say it was kept, and print the diff of what it would have written', async () => {
    const existing: OpenedPolicyFile = { uid: 501, mode: 0o100600, content: JSON.stringify({ mode: 'allowlist', principals: [OWNER], ops: ['fs_read'], roots: ['/srv'], envAllowlist: [] }, null, 2) + '\n' };
    const d = deps({ existing });
    const c = ctx();
    expect(await enroll(d, c)).toBe(EXIT_SUCCESS);
    expect(d.writes).toHaveLength(0);
    expect(c.out.text()).toMatch(/kept/i);
    const out = c.out.text();
    // Unified-style: lines only the existing file has are `-`, lines only the scaffold has are `+`.
    expect(out).toMatch(/^-\s+"mode": "allowlist",$/m);
    expect(out).toMatch(/^\+\s+"mode": "ask",$/m);
    expect(out).toMatch(/^\+\s+"fs_write"$/m);
    expect(out).toMatch(/^-\s+"\/srv"$/m);
    expect(out).toMatch(new RegExp(`^\\+\\s+"${CWD}"$`, 'm'));
  });

  describe('GA wave 2 · leaf 3 — Tier A file ops headless, Tier B exec never', () => {
    it('given a serverPolicy allowing fs_read only, should scaffold ops [fs_read]', async () => {
      const d = deps({ response: { ...ENROLLED, serverPolicy: { ops: ['fs_read'], checkpoint: false } } });
      const c = ctx();
      expect(await enroll(d, c)).toBe(EXIT_SUCCESS);
      expect((JSON.parse(d.writes[0]!.content) as { ops: string[] }).ops).toEqual(['fs_read']);
    });

    it('given a serverPolicy that ALLOWS exec, should NEVER write exec into the machine ops — exec reaches the ask verdict by construction', async () => {
      const d = deps({ response: { ...ENROLLED, serverPolicy: { ops: ['exec', 'fs_write', 'fs_read'], checkpoint: false } } });
      const c = ctx();
      expect(await enroll(d, c)).toBe(EXIT_SUCCESS);
      const policy = JSON.parse(d.writes[0]!.content) as { ops: string[] };
      expect(policy.ops).toEqual(['fs_read', 'fs_write']);
      expect(policy.ops).not.toContain('exec');
      expect(c.out.text()).toMatch(/exec/);
      expect(c.out.text()).toMatch(/ask/);
    });

    it('given a serverPolicy allowing only exec, should scaffold ops [] and say so', async () => {
      const d = deps({ response: { ...ENROLLED, serverPolicy: { ops: ['exec'], checkpoint: false } } });
      const c = ctx();
      expect(await enroll(d, c)).toBe(EXIT_SUCCESS);
      expect((JSON.parse(d.writes[0]!.content) as { ops: string[] }).ops).toEqual([]);
    });

    it('given a serverPolicy the strict shape refuses (unknown op, missing field, not an object), should scaffold ops [] — never guess', async () => {
      for (const serverPolicy of [{ ops: ['fs_read', 'pty_open', 'root'], checkpoint: false }, { ops: ['fs_read'] }, 'fs_read', null, { ops: 'fs_read', checkpoint: false }]) {
        const d = deps({ response: { ...ENROLLED, serverPolicy } });
        const c = ctx();
        expect(await enroll(d, c)).toBe(EXIT_SUCCESS);
        expect((JSON.parse(d.writes[0]!.content) as { ops: string[] }).ops, JSON.stringify(serverPolicy)).toEqual([]);
      }
    });

    it('given an older server that did not answer serverPolicy, should scaffold ops []', async () => {
      const { serverPolicy: _omitted, ...withoutPolicy } = ENROLLED;
      const d = deps({ response: withoutPolicy });
      const c = ctx();
      expect(await enroll(d, c)).toBe(EXIT_SUCCESS);
      expect((JSON.parse(d.writes[0]!.content) as { ops: string[] }).ops).toEqual([]);
    });

    it('the scaffold is always mode ask with principals [owner] and mode 600 (the writer is the 0600 one), whatever the server policy', async () => {
      const d = deps({ response: { ...ENROLLED, serverPolicy: { ops: ['exec', 'fs_read'], checkpoint: false } } });
      const c = ctx();
      await enroll(d, c);
      expect(JSON.parse(d.writes[0]!.content)).toMatchObject({ mode: 'ask', principals: [OWNER] });
    });
  });

  describe('an existing policy that does NOT name the owner (it could only ever refuse them)', () => {
    const foreign: OpenedPolicyFile = { uid: 501, mode: 0o100600, content: JSON.stringify({ mode: 'ask', principals: ['usr_someone_else'], ops: [], roots: ['/srv'], envAllowlist: [] }) };
    const policyPath = `${HOME}/.pagespace/env-policy.json`;

    it('should move it aside to a timestamped backup, write a fresh scaffold naming the owner, and say both', async () => {
      const d = deps({ existing: foreign });
      const c = ctx();
      expect(await enroll(d, c)).toBe(EXIT_SUCCESS);
      expect(d.movedAside).toEqual([{ path: policyPath, backupPath: `${policyPath}.bak-2023-11-14T22-13-20-000Z` }]);
      expect(d.writes).toHaveLength(1);
      expect(JSON.parse(d.writes[0]!.content)).toMatchObject({ principals: [OWNER], roots: [CWD] });
      const out = c.out.text();
      expect(out).toContain('did not name you');
      expect(out).toContain(`${policyPath}.bak-2023-11-14T22-13-20-000Z`);
      expect(out).toMatch(/Wrote a starter policy/);
    });

    it('with --json, should report where the old policy went', async () => {
      const d = deps({ existing: foreign });
      const c = ctx();
      await d.handler(c.ctx, intent(['env', 'enroll', 'enr_1', 'CODE', '--host', 'https://ps.test', '--json']));
      expect(JSON.parse(c.out.text()).policy).toMatchObject({ scaffolded: true, kept: false, replacedBackup: `${policyPath}.bak-2023-11-14T22-13-20-000Z` });
    });

    it('given the move fails, should leave the old file, write nothing, and exit non-zero naming principal_not_allowed', async () => {
      const d = deps({ existing: foreign, moveAsidePolicyFile: async () => { throw new Error('EACCES'); } });
      const c = ctx();
      expect(await enroll(d, c)).not.toBe(EXIT_SUCCESS);
      expect(d.writes).toHaveLength(0);
      expect(c.err.text()).toContain('principal_not_allowed');
      expect(c.err.text()).toContain('EACCES');
    });

    it('given enroll runs from a root the parser refuses, should KEEP the old file (no backup, no write) and warn, rather than leave no policy at all', async () => {
      const d = deps({ existing: foreign, cwd: () => '/' });
      const c = ctx();
      await enroll(d, c);
      expect(d.movedAside).toHaveLength(0);
      expect(d.writes).toHaveLength(0);
      expect(c.err.text()).toContain('principal_not_allowed');
    });

    it('given an existing file that does not PARSE, should leave it alone — we cannot tell whose it is', async () => {
      const d = deps({ existing: { uid: 501, mode: 0o100600, content: '{ not json' } });
      const c = ctx();
      await enroll(d, c);
      expect(d.movedAside).toHaveLength(0);
      expect(d.writes).toHaveLength(0);
      expect(c.out.text()).toMatch(/kept/i);
    });
  });

  it('given a server that did not answer ownerId (an older deployment), should enroll, scaffold nothing, and say why', async () => {
    const { ownerId: _omitted, ...withoutOwner } = ENROLLED;
    const d = deps({ response: withoutOwner });
    const c = ctx();
    expect(await enroll(d, c)).toBe(EXIT_SUCCESS);
    expect(d.writes).toHaveLength(0);
    expect(c.err.text()).toMatch(/owner/i);
  });

  it("given enrol runs from '/' (a root the strict parser rejects), should write NOTHING, exit non-zero from the scaffold step, and say the enrollment succeeded, exactly why no policy was written, and what to write (Codex P2)", async () => {
    const d = deps({ cwd: () => '/' });
    const c = ctx();
    expect(await enroll(d, c)).not.toBe(EXIT_SUCCESS);
    expect(d.writes).toHaveLength(0);
    expect(c.out.text()).toContain('Enrolled this machine as environment env_1');
    const err = c.err.text();
    expect(err).toMatch(/filesystem root/i);
    expect(err).toContain(`${HOME}/.pagespace/env-policy.json`);
    expect(err).toContain('"roots"');
    expect(err).toContain(OWNER);
  });

  it('given the policy write fails, should still report the enrollment as done (the key is pinned), print the failure — never the key — and exit non-zero for the scaffold step', async () => {
    const d = deps({
      writePolicyFile: async () => {
        throw new Error('EROFS');
      },
    });
    const c = ctx();
    expect(await enroll(d, c)).not.toBe(EXIT_SUCCESS);
    expect(c.err.text()).toContain('EROFS');
    expect(c.out.text()).toContain('Enrolled this machine as environment env_1');
    expect(`${c.out.text()}${c.err.text()}`).not.toContain('PRIV');
  });

  it('with --json, should include the policy path and whether it was scaffolded', async () => {
    const d = deps();
    const c = ctx();
    expect(await d.handler(c.ctx, intent(['env', 'enroll', 'enr_1', 'CODE', '--host', 'https://ps.test', '--json']))).toBe(EXIT_SUCCESS);
    expect(JSON.parse(c.out.text())).toMatchObject({ envId: 'env_1', ownerId: OWNER, policy: { path: `${HOME}/.pagespace/env-policy.json`, scaffolded: true } });
  });
});

describe('pagespace env policy — a policy naming OTHER users is honoured, and says what that means (D-6)', () => {
  const policy = (principals: string[]) => ({ uid: 501, mode: 0o100600, content: JSON.stringify({ mode: 'ask', principals, ops: [], roots: ['/srv'], envAllowlist: [] }) });
  const handler = (principals: string[]) => createEnvPolicyHandler({ homedir: HOME, uid: 501, openPolicy: () => policy(principals) });

  it('given one principal, should print the policy with no warning', async () => {
    const c = ctx();
    expect(await handler([OWNER])(c.ctx, intent(['env', 'policy']))).toBe(EXIT_SUCCESS);
    expect(c.err.text()).toBe('');
  });

  it('given more than one principal, should still exit 0 (in force) but warn, naming D-6: every listed user can run commands as you on this machine, and PageSpace itself only ever binds the owner', async () => {
    const c = ctx();
    expect(await handler([OWNER, 'usr_friend'])(c.ctx, intent(['env', 'policy']))).toBe(EXIT_SUCCESS);
    expect(c.err.text()).toContain('D-6');
    expect(c.err.text()).toContain('usr_friend');
    expect(c.err.text()).toMatch(/as you/);
  });
});

describe('pagespace env policy — exec in an allowlist policy is honoured, and the daemon is LOUD about it (GA wave 3, leaf 7; Codex P1 on #2584)', () => {
  const handler = (mode: string, ops: string[]) => createEnvPolicyHandler({ homedir: HOME, uid: 501, openPolicy: () => ({ uid: 501, mode: 0o100600, content: JSON.stringify({ mode, principals: [OWNER], ops, roots: ['/srv'], envAllowlist: [] }) }) });

  it('given mode allowlist with exec in ops, should exit 0 but print ONE line naming the consequence (commands run without a click) and the way back (remove exec from ops)', async () => {
    const c = ctx();
    expect(await handler('allowlist', ['fs_read', 'exec'])(c.ctx, intent(['env', 'policy']))).toBe(EXIT_SUCCESS);
    const lines = c.err.text().trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/exec is allowlisted: commands run on this machine without a click/);
    expect(lines[0]).toMatch(/remove exec from ops to restore the approval prompt/);
  });

  it('given ask mode with exec, or allowlist without exec, should print nothing', async () => {
    for (const [mode, ops] of [['ask', ['exec']], ['allowlist', ['fs_read', 'fs_write']]] as const) {
      const c = ctx();
      expect(await handler(mode, [...ops])(c.ctx, intent(['env', 'policy']))).toBe(EXIT_SUCCESS);
      expect(c.err.text()).toBe('');
    }
  });
});

describe('A6: a policy root that covers the whole home directory is honoured, and the daemon is LOUD about it', () => {
  const policyHandler = (roots: string[]) =>
    createEnvPolicyHandler({ homedir: HOME, uid: 501, openPolicy: () => ({ uid: 501, mode: 0o100600, content: JSON.stringify({ mode: 'ask', principals: [OWNER], ops: [], roots, envAllowlist: [] }) }) });

  it('given roots that include the home directory exactly, `env policy` should exit 0 and print ONE line naming ~/.ssh and the way to narrow it', async () => {
    const c = ctx();
    expect(await policyHandler([HOME])(c.ctx, intent(['env', 'policy']))).toBe(EXIT_SUCCESS);
    const lines = c.err.text().trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/covers your whole home directory/);
    expect(lines[0]).toMatch(/\.ssh/);
    expect(lines[0]).toMatch(/Narrow "roots"/);
  });

  it('given a root that is an ANCESTOR of home, should warn the same way; given an ordinary project root, should print nothing', async () => {
    const wide = ctx();
    await policyHandler(['/home'])(wide.ctx, intent(['env', 'policy']));
    expect(wide.err.text()).toMatch(/covers your whole home directory/);
    const quiet = ctx();
    await policyHandler([`${HOME}/code/project`])(quiet.ctx, intent(['env', 'policy']));
    expect(quiet.err.text()).toBe('');
  });

  it('given enroll scaffolding a policy rooted at HOME, should print the warning THERE — while the owner is at the keyboard and can still choose differently', async () => {
    const d = deps({ cwd: () => HOME });
    const c = ctx();
    expect(await enroll(d, c)).toBe(EXIT_SUCCESS);
    expect(d.writes[0]?.content).toContain(`"${HOME}"`);
    expect(c.err.text()).toMatch(/covers your whole home directory/);
  });

  it('given enroll scaffolding an ordinary project root, should print no such warning', async () => {
    const d = deps();
    const c = ctx();
    expect(await enroll(d, c)).toBe(EXIT_SUCCESS);
    expect(c.err.text()).not.toMatch(/covers your whole home directory/);
  });
});
