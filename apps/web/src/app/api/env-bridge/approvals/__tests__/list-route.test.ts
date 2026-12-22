/**
 * `GET /api/env-bridge/approvals` (GA wave 3, leaf 6) — the account page's
 * read, owner-only by construction — and THE INVARIANT the mirror rests on:
 * no code path on the server sends an approval TO a machine. The server may
 * list and revoke; the machine's file is authoritative for allow. Pinned by
 * reading the source of every approval-shaped module, not by mocking.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

vi.mock('@pagespace/lib/audit/audit-log', () => ({ audit: vi.fn(), auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { api: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } } }));
vi.mock('@pagespace/lib/services/drive-envs/local-envs-enabled', () => ({ isLocalEnvsEnabled: vi.fn(() => true) }));
vi.mock('@/lib/auth', () => ({ authenticateRequestWithOptions: vi.fn(), isAuthError: vi.fn(() => false) }));
vi.mock('@/lib/drive-envs/drive-envs-runtime', () => ({ listOwnerApprovals: vi.fn() }));

import { GET } from '../route';
import { authenticateRequestWithOptions } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import { listOwnerApprovals } from '@/lib/drive-envs/drive-envs-runtime';

const OWNER = 'user-owner';
const ROW = { id: 'ch_1', envId: 'env-1', driveId: 'drive-1', envName: 'mac', envLabel: 'jono-macstudio', userId: OWNER, op: 'exec', summary: 'exec: git status', scope: '30d', createdAt: '2026-09-09T12:00:00.000Z', expiresAt: null, revokedAt: null, revokeAcknowledgedAt: null };
const get = () => GET(new Request('http://localhost/api/env-bridge/approvals'));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isLocalEnvsEnabled).mockReturnValue(true);
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: OWNER } as never);
  vi.mocked(listOwnerApprovals).mockResolvedValue([ROW] as never);
});

describe('GET /api/env-bridge/approvals', () => {
  it('given the flag off, should answer 404 and read nothing', async () => {
    vi.mocked(isLocalEnvsEnabled).mockReturnValue(false);
    expect((await get()).status).toBe(404);
    expect(listOwnerApprovals).not.toHaveBeenCalled();
  });

  it('given a signed-in user, should list by OWNER = the caller and audit the read', async () => {
    const r = await get();
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ approvals: [ROW] });
    expect(listOwnerApprovals).toHaveBeenCalledWith(OWNER);
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'data.read', userId: OWNER, resourceType: 'drive_env_approval', details: expect.objectContaining({ route: 'env-bridge/approvals', operation: 'list', rows: 1 }) }));
  });
});

/**
 * THE ASYMMETRY, on the server side. Wave 2 pinned that the codec has no
 * frame that can add an approval and that the daemon only ever writes its own
 * store. This pins the server half: the modules that hold, list or revoke
 * approvals never build a grant frame, never carry an approvalIntent, and
 * the only wire frame any of them names is `revoke`.
 */
describe('no code path sends an approval TO the machine (GA wave 2 invariant, server half)', () => {
  const WEB = path.resolve(__dirname, '..', '..', '..', '..', '..');
  const LIB = path.resolve(WEB, '..', '..', '..', 'packages', 'lib', 'src');
  const files = [
    path.join(WEB, 'app', 'api', 'env-bridge', 'approvals', 'route.ts'),
    path.join(WEB, 'app', 'api', 'drives', '[driveId]', 'envs', '[envId]', 'approvals', 'route.ts'),
    path.join(WEB, 'app', 'api', 'drives', '[driveId]', 'envs', '[envId]', 'approvals', '[approvalId]', 'route.ts'),
    path.join(WEB, 'app', 'api', 'env-bridge', 'machines', 'route.ts'),
    path.join(WEB, 'app', '(classic)', 'settings', 'local-envs', 'page.tsx'),
    path.join(WEB, 'components', 'settings', 'EnvApprovalsList.tsx'),
    // Imago's list and revoke, in one module.
    path.join(WEB, 'imago', 'ui', 'settings', 'assistant-environments', 'assistant-environments.tsx'),
    path.join(WEB, 'hooks', 'drive-envs', 'useEnvApprovals.ts'),
    path.join(LIB, 'services', 'drive-envs', 'approval-mirror-store.ts'),
  ];

  it('every approval-shaped module exists and none builds or sends a grant, carries an approvalIntent, or names a frame other than revoke', () => {
    for (const file of files) {
      // ONE fs call per path (CodeQL js/file-system-race): a missing module throws ENOENT here, naming the file.
      let source: string;
      try {
        source = readFileSync(file, 'utf8');
      } catch (error) {
        throw new Error(`${file}: ${String(error)}`);
      }
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code, file).not.toMatch(/sendGrant\(|signGrantFrame\(|approvalIntent|grant_exec|grant_fs_read|grant_fs_write|grant_pty_open|encodeFrame\(/);
      const frameTypes = [...code.matchAll(/type: '([a-z_]+)'/g)].map((m) => m[1]).filter((t) => t !== undefined);
      expect(frameTypes.filter((t) => t !== 'revoke' && t !== 'form'), file).toEqual([]);
    }
  });

  it('the mirror store exposes no write that a request body could drive into an allow: its writers are remember (the click ran), markRevoked, markAcknowledged, expireSessionRowsForOtherEpoch (which can only SHORTEN a row\'s life) and reconcile (the machine\'s own signed list, LEN-36)', () => {
    const source = readFileSync(path.join(LIB, 'services', 'drive-envs', 'approval-mirror-store.ts'), 'utf8');
    const methods = [...source.matchAll(/^  (?:async )?([a-zA-Z]+)\(/gm)].map((m) => m[1]);
    // expireSessionRowsForOtherEpoch (Codex P2 #7, review round 1) is a writer, but it sets `expiresAt = now` on session rows of
    // another daemon process and nothing else: it never creates a row, never lengthens one, never clears a revoke — so no request
    // body could drive it into an allow. The property this scan guards is "no write widens"; the body check below pins that shape.
    expect(methods.sort()).toEqual(['expireSessionRowsForOtherEpoch', 'findById', 'reconcile', 'listActiveForEnv', 'listActiveForOwner', 'listUnacknowledgedRevokes', 'markAcknowledged', 'markRevoked', 'remember'].sort());
    const start = source.indexOf('async expireSessionRowsForOtherEpoch(');
    expect(start).toBeGreaterThan(0);
    const body = source.slice(start, source.indexOf('\n    },', start));
    expect(body).toMatch(/\.update\(driveEnvApprovals\)\s*\.set\(\{ expiresAt: now \}\)/);
    // `chat` rows (LEN-3) live in the daemon process exactly like `session` rows, and expire with it.
    expect(body).toMatch(/inArray\(driveEnvApprovals\.scope, \['chat', 'session'\]\)/);
    expect(body).not.toMatch(/insert\(|revokedAt|revokeAcknowledgedAt|expiresAt: null/);
  });

  it('LEN-36: reconcile writes the mirror only from the machine\'s own signed hello, never touches a revoke, and a row it adds is marked found on the computer', () => {
    const source = readFileSync(path.join(LIB, 'services', 'drive-envs', 'approval-mirror-store.ts'), 'utf8');
    const start = source.indexOf('async reconcile(');
    expect(start).toBeGreaterThan(0);
    const body = source.slice(start, source.indexOf('\n    },', start));
    // What it adds is marked as found on the computer — never passed off as an owner's click.
    expect(body).toMatch(/origin: 'computer' as const/);
    // It never writes a revoke decision or an ack: those stay the revoke path's.
    expect(body).not.toMatch(/\.set\(\{[^}]*revoke/);
    expect(body).not.toMatch(/\.values\([\s\S]*revoke[\s\S]*\.onConflictDoNothing/);
    // Every update it makes is scoped to this env and to a row nobody has revoked.
    expect(body.match(/\.update\(driveEnvApprovals\)/g)).toHaveLength(2);
    expect(body.match(/isNull\(driveEnvApprovals\.revokedAt\)/g)?.length).toBeGreaterThanOrEqual(3);
    // The epoch check and the writes are one step: the env row is read FOR SHARE inside the reconcile's transaction, so a
    // newer hello's recordHello waits for it — never check-then-act (delta review on #3118).
    expect(body).toMatch(/return db\.transaction\(async \(tx\) =>/);
    expect(body).toMatch(/from\(driveEnvLocal\)[^;]*\.for\('share'\)/);
    expect(body).not.toMatch(/await db\./);
    // And the only caller hands it the approvals from a hello whose signature already verified.
    const route = readFileSync(path.join(WEB, 'app', 'api', 'env-bridge', 'ws', 'route.ts'), 'utf8');
    expect(route.indexOf('reconcileEnvApprovals({ envId, held: frame.approvals')).toBeGreaterThan(route.indexOf('verifyHello({ hello: frame'));
  });

  it('the replay only ever sends `revoke` frames with an approvalId, keyed on rows the mirror already holds', () => {
    const source = readFileSync(path.join(WEB, 'lib', 'env-bridge', 'revoke.ts'), 'utf8');
    const start = source.indexOf('export async function replayUnacknowledgedApprovalRevokes');
    expect(start).toBeGreaterThan(0);
    const body = source.slice(start);
    expect(body).toMatch(/listUnacknowledgedEnvApprovalRevokes\(input\.envId\)/);
    expect(body).toMatch(/notifyMachineOfApprovalRevoke\(/);
    expect(body).not.toMatch(/sendGrant\(|signGrantFrame\(|approvalIntent|remember\(/);
    // The web dir has no other file that lists env dirs by name — a sanity check the scan above is not vacuous.
    //
    // It is also a deliberate speed bump: a NEW route under `env-bridge/` has to
    // be added here on purpose, by someone who has just read what this test is
    // for. `environments` (the global assistant's discovery read) is a GET that
    // lists rows the caller owns and returns no frame to any machine — the scan
    // above is what actually enforces that, and this line is the acknowledgement.
    // `desktop-pairing` creates or checks an enrollment and sends no grants or approval frames.
    expect(readdirSync(path.join(WEB, 'app', 'api', 'env-bridge')).filter((name) => !name.startsWith('__')).sort()).toEqual(['activity', 'approvals', 'desktop-pairing', 'enroll', 'environments', 'machines', 'token', 'ws'].sort());
  });
});
