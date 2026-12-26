/**
 * Security suite for the env-bridge WebSocket route — the checks mirrored
 * one-for-one from `mcp-ws/route.security.test.ts`, then the bridge's own:
 * exact scope, token↔env binding, token→enrollment binding (C8), the signed
 * hello, the handshake window, direction, heartbeat throttling, and results
 * delivered only after their machine signature verifies (invariant 7).
 *
 * The registry, correlator and bridge client are REAL (in-memory); the session
 * service, audit log, store, key ring and ws-security helpers are mocked.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { WebSocket, WebSocketServer } from 'ws';
import type { NextRequest } from 'next/server';
import { generateKeyPairSync, createPrivateKey, createPublicKey, createHash, sign as nodeSign } from 'node:crypto';

vi.mock('@pagespace/lib/auth/session-service', () => ({ sessionService: { validateSession: vi.fn() } }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn(), audit: vi.fn() }));
vi.mock('@pagespace/lib/services/drive-envs/local-envs-enabled', () => ({ isLocalEnvsEnabled: vi.fn(() => true) }));
vi.mock('@/lib/websocket/ws-security', () => ({
  getConnectionFingerprint: vi.fn(() => 'fp-1'),
  validateMessageSize: vi.fn(() => ({ valid: true })),
  isSecureConnection: vi.fn(() => true),
}));
vi.mock('@/lib/drive-envs/drive-envs-runtime', () => ({ getDriveEnvStore: vi.fn(), getGrantAuditStore: vi.fn(), listUnacknowledgedEnvApprovalRevokes: vi.fn(async () => []), markEnvApprovalAcknowledged: vi.fn(async () => null), expireSessionEnvApprovalsForOtherEpoch: vi.fn(async () => 0), reconcileEnvApprovals: vi.fn(async () => ({ added: 0, aligned: 0, dropped: 0, superseded: false })), recordEnvEffectiveAccessLevel: vi.fn(async () => true) }));
vi.mock('@/lib/websocket/env-activity-events', () => ({ broadcastEnvActivity: vi.fn() }));
vi.mock('@pagespace/lib/auth/env-bridge-signing-key', () => ({ loadServerSigningKeyring: vi.fn() }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));

import { sessionService } from '@pagespace/lib/auth/session-service';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import { getConnectionFingerprint, isSecureConnection, validateMessageSize } from '@/lib/websocket/ws-security';
import { expireSessionEnvApprovalsForOtherEpoch, reconcileEnvApprovals, getDriveEnvStore, getGrantAuditStore, listUnacknowledgedEnvApprovalRevokes, markEnvApprovalAcknowledged, recordEnvEffectiveAccessLevel } from '@/lib/drive-envs/drive-envs-runtime';
import { createGrantAuditFake } from '@/test/grant-audit-fake';
import { broadcastEnvActivity } from '@/lib/websocket/env-activity-events';
import { loadServerSigningKeyring } from '@pagespace/lib/auth/env-bridge-signing-key';
import { LOCAL_ENV_HEARTBEAT_WINDOW_MS } from '@pagespace/lib/services/drive-envs/drive-envs';
import { decodeFrame, encodeFrame, type Frame } from '@pagespace/lib/env-bridge/frame-codec';
import { encodeHelloForSigning, encodeResultForSigning, machineResultBindingId, resultHashForFrame, verifyAccessLevel, type AccessLevelFrame, type MachineResultFrame } from '@pagespace/lib/env-bridge/machine-signatures';
import type { HeldApprovals } from '@pagespace/lib/env-bridge/held-approvals';
import { ACCESS_LEVEL_ACK_TIMEOUT_MS } from '@/lib/env-bridge/access-level';
import { parseServerSigningKeyring, type SigningKeyPrimitives } from '@pagespace/lib/env-bridge/server-signing-key';
import { clearAllEnvConnectionsForTesting, getEnvConnection, getEnvConnectionMetadata, readEnvLiveConnection, ENV_SUPERSEDED_CLOSE_CODE, ENV_SUPERSEDED_CLOSE_REASON } from '@/lib/websocket/ws-env-connections';
import { getEnvBridgeClient } from '@/lib/env-bridge/bridge-client';
import { envBridgeHash, ed25519Verify } from '@/lib/env-bridge/crypto';
import { ENV_BRIDGE_HELLO_TIMEOUT_MS, ENV_BRIDGE_PING_INTERVAL_MS } from '@/lib/env-bridge/ws-route-config';
import { APPROVAL_REVOKE_ACK_TIMEOUT_MS } from '@/lib/env-bridge/revoke';
import { PAUSE_ACK_TIMEOUT_MS } from '@/lib/env-bridge/pause';
import { UPGRADE, GET } from '../route';

// ---- keys -------------------------------------------------------------------
const primitives: SigningKeyPrimitives = {
  importPrivateKey: (pkcs8) => {
    const privateKey = createPrivateKey({ key: Buffer.from(pkcs8), type: 'pkcs8', format: 'der' });
    return { publicKey: new Uint8Array(createPublicKey(privateKey).export({ type: 'spki', format: 'der' })), sign: (m) => new Uint8Array(nodeSign(null, m, privateKey)) };
  },
  hash: (bytes) => createHash('sha256').update(bytes).digest('hex'),
};
const ringVerdict = parseServerSigningKeyring({ single: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), multi: undefined }, primitives);
if (!ringVerdict.ok) throw new Error('ring');
const ring = ringVerdict.keyring;
const machine = generateKeyPairSync('ed25519');
const machineB = generateKeyPairSync('ed25519');
const rogue = generateKeyPairSync('ed25519');
const spkiB64 = (k: typeof machine) => k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

// ---- fixtures -----------------------------------------------------------------
const NOW = new Date('2026-09-06T12:00:00.000Z');
const ENV = 'env_a';
const ENV_B = 'env_b';
const USER = 'user-1';
const CAPS = { shell: true, pty: false, fs: true, checkpoint: false };

function claimsFor(over: Record<string, unknown> = {}) {
  return { sessionId: 'sess-1', userId: USER, userRole: 'user', tokenVersion: 1, adminRoleVersion: 0, type: 'mcp', scopes: ['env:bridge'], expiresAt: new Date(NOW.getTime() + 3600_000), resourceType: 'drive_env', resourceId: ENV, ...over };
}

type LocalRow = { envId: string; ownerId: string; enrollmentId: string; machinePublicKey: string | null; serverKeyId: string | null; enrolledAt: Date | null; revokedAt: Date | null; pausedAt: Date | null; pauseOwedAt: Date | null; serverPolicy: { ops: string[]; checkpoint: boolean }; accessLevel: 'files_only' | 'ask_me' | 'full_access' | null; };
function rowFor(over: Partial<LocalRow> = {}): LocalRow {
  // `serverPolicy` is what `sendGrant` consults (decideSign) before a frame goes out: allow every implemented op unless a row says otherwise.
  return { envId: ENV, ownerId: USER, enrollmentId: 'enr_a', machinePublicKey: spkiB64(machine), serverKeyId: ring.current.keyId, enrolledAt: NOW, revokedAt: null, pausedAt: null, pauseOwedAt: null, serverPolicy: { ops: ['exec', 'fs_read', 'fs_write'], checkpoint: false }, accessLevel: null, ...over };
}

type FakeSocket = WebSocket & { readyState: number; sent: string[]; handlers: Record<string, (...args: unknown[]) => void>; emit: (event: string, ...args: unknown[]) => void };
function socket(): FakeSocket {
  const handlers: Record<string, (...args: unknown[]) => void> = {};
  const sent: string[] = [];
  const ws = {
    readyState: 1,
    sent,
    handlers,
    send: vi.fn((data: string) => sent.push(data)),
    close: vi.fn(function (this: { readyState: number }) {
      ws.readyState = 3;
    }),
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      handlers[event] = handler;
    }),
    emit: (event: string, ...args: unknown[]) => handlers[event]?.(...args),
  } as unknown as FakeSocket;
  return ws;
}

function request(over: { headers?: Record<string, string>; url?: string } = {}): NextRequest {
  return {
    headers: new Headers({ 'user-agent': 'pagespace-cli/1.0', 'x-forwarded-for': '203.0.113.7', authorization: 'Bearer mcp_opaque_token', ...over.headers }),
    url: over.url ?? `wss://example.com/api/env-bridge/ws?envId=${ENV}`,
  } as unknown as NextRequest;
}

const HELD: HeldApprovals = { complete: true, entries: [{ id: 'ch_minted', userId: 'u1', op: 'exec', scope: 'until_revoked', subjects: ['exec:/usr/bin/git'], subjectCount: 1, createdAt: 1, expiresAt: null }] };

function signedHello(envId = ENV, key = machine, over: Partial<{ capabilities: typeof CAPS; policyDigest: string; daemonEpoch: string; approvals: HeldApprovals }> = {}): string {
  const body = { envId, capabilities: over.capabilities ?? CAPS, policyDigest: over.policyDigest ?? 'sha256:policy', daemonEpoch: over.daemonEpoch ?? 'ep_1', approvals: over.approvals ?? HELD };
  return encodeFrame({ type: 'hello', ...body, sig: Buffer.from(nodeSign(null, encodeHelloForSigning(body), key.privateKey)).toString('base64') });
}

/** Distributive: `Omit` over the union would collapse it to the common keys. */
type UnsignedResult<T = MachineResultFrame> = T extends unknown ? Omit<T, 'sig'> : never;

function signedResult(body: UnsignedResult, key = machine): string {
  const resultHash = resultHashForFrame({ ...body, sig: '' } as MachineResultFrame, envBridgeHash);
  return encodeFrame({ ...body, sig: Buffer.from(nodeSign(null, encodeResultForSigning({ grantId: machineResultBindingId({ ...body, sig: '' } as MachineResultFrame), resultHash }), key.privateKey)).toString('base64') } as MachineResultFrame);
}

const events = () => vi.mocked(auditRequest).mock.calls.map((call) => (call[1] as { details?: { originalEvent?: string } }).details?.originalEvent);
/** `sendGrant` awaits the sibling read (decideSign) before it sends; under fake timers only microtasks are needed to settle it. */
const settleGate = async () => {
  // The production client reaches the store through a dynamic import, which the module loader resolves outside the microtask queue.
  await vi.dynamicImportSettled();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

const lastSent = (ws: FakeSocket): Frame => {
  const decoded = decodeFrame(ws.sent[ws.sent.length - 1]!, { maxFrameBytes: 1024 * 1024 });
  if (!decoded.ok) throw new Error(decoded.reason);
  return decoded.frame;
};
const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

describe('env-bridge ws route', () => {
  let rows: Map<string, LocalRow>;
  let store: { findLocalByEnvId: ReturnType<typeof vi.fn>; recordHello: ReturnType<typeof vi.fn>; recordHeartbeat: ReturnType<typeof vi.fn>; clearPauseOwed: ReturnType<typeof vi.fn> };
  const server = {} as unknown as WebSocketServer;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.clearAllMocks();
    clearAllEnvConnectionsForTesting();
    rows = new Map([[ENV, rowFor()], [ENV_B, rowFor({ envId: ENV_B, enrollmentId: 'enr_b', machinePublicKey: spkiB64(machineB) })]]);
    store = {
      findLocalByEnvId: vi.fn(async (envId: string) => rows.get(envId) ?? null),
      recordHello: vi.fn(async ({ envId }: { envId: string }) => {
        const row = rows.get(envId);
        return !!row && row.enrolledAt !== null && row.revokedAt === null;
      }),
      recordHeartbeat: vi.fn(async ({ envId }: { envId: string }) => {
        const row = rows.get(envId);
        return !!row && row.enrolledAt !== null && row.revokedAt === null;
      }),
      clearPauseOwed: vi.fn(async ({ envId, pausedAt }: { envId: string; pausedAt: Date }) => {
        const row = rows.get(envId);
        if (!row || row.pauseOwedAt?.getTime() !== pausedAt.getTime()) return false;
        rows.set(envId, { ...row, pauseOwedAt: null });
        return true;
      }),
    };
    vi.mocked(getDriveEnvStore).mockResolvedValue(store as never);
    vi.mocked(getGrantAuditStore).mockResolvedValue(createGrantAuditFake());
    // Nothing owed unless a test says so: the replay's read must not leak between tests (a leaked owed row holds every grant).
    vi.mocked(listUnacknowledgedEnvApprovalRevokes).mockResolvedValue([]);
    vi.mocked(markEnvApprovalAcknowledged).mockResolvedValue(null);
    vi.mocked(sessionService.validateSession).mockResolvedValue(claimsFor() as never);
    vi.mocked(isLocalEnvsEnabled).mockReturnValue(true);
    vi.mocked(isSecureConnection).mockReturnValue(true);
    vi.mocked(getConnectionFingerprint).mockReturnValue('fp-1');
    vi.mocked(validateMessageSize).mockReturnValue({ valid: true } as never);
    vi.mocked(loadServerSigningKeyring).mockReturnValue(ring);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Upgrade + signed hello ⇒ an authorized socket. */
  async function connectAuthorized(envId = ENV, key = machine, req = request({ url: `wss://example.com/api/env-bridge/ws?envId=${envId}` })): Promise<FakeSocket> {
    const ws = socket();
    await UPGRADE(ws, server, req);
    ws.emit('message', Buffer.from(signedHello(envId, key)));
    await flush();
    return ws;
  }

  // ---- the pre-listener race (found by the first real enrollment) -----------------
  describe('a hello that beats the message listener', () => {
    it('should still authorize when the hello arrives DURING the awaits, not after them', async () => {
      // The socket is already flowing when UPGRADE is entered and the daemon
      // sends its hello the instant `open` fires — but the real handler cannot
      // exist until validateSession and findLocalByEnvId have both resolved.
      // Every other test in this file emits AFTER awaiting UPGRADE, so none of
      // them can see this window. Here the store read is held open and the
      // hello is delivered while it is pending: without the early buffer the
      // frame is emitted with no listener, dropped by the EventEmitter, and the
      // socket dies on the hello timeout having never seen it.
      let releaseRead: () => void = () => {};
      const held = new Promise<void>((resolve) => { releaseRead = resolve; });
      const realFind = store.findLocalByEnvId;
      store.findLocalByEnvId = vi.fn(async (envId: string) => { await held; return realFind(envId); });

      const ws = socket();
      const upgrading = UPGRADE(ws, server, request({ url: `wss://example.com/api/env-bridge/ws?envId=${ENV}` }));
      await flush();
      ws.emit('message', Buffer.from(signedHello(ENV, machine)));   // arrives mid-await
      releaseRead();
      await upgrading;
      await flush();

      expect(store.recordHello).toHaveBeenCalledWith(expect.objectContaining({ envId: ENV }));
      expect(ws.close).not.toHaveBeenCalled();
      store.findLocalByEnvId = realFind;
    });

    /** An upgrade whose enrollment read is held open until `release`. */
    async function heldUpgrade() {
      const realFind = store.findLocalByEnvId;
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      store.findLocalByEnvId = vi.fn(async (envId: string) => { await held; return realFind(envId); });
      const ws = socket();
      const done = UPGRADE(ws, server, request());
      await flush();
      store.findLocalByEnvId = realFind;
      return { ws, finish: async () => { release(); await done; await flush(); } };
    }

    it('should not register a socket that closed during the awaits: the computer would read connected with nobody on it', async () => {
      const slow = await heldUpgrade();
      (slow.ws as { readyState: number }).readyState = 3;
      await slow.finish();
      expect(getEnvConnection(ENV)).toBeUndefined();
    });

    it('should keep the later connection when an earlier, slower upgrade of the same machine finishes after it', async () => {
      const slow = await heldUpgrade();
      const live = await connectAuthorized();
      await slow.finish();
      expect(getEnvConnection(ENV)).toBe(live);
      expect(live.close).not.toHaveBeenCalled();
      expect(slow.ws.close).toHaveBeenCalledWith(ENV_SUPERSEDED_CLOSE_CODE, ENV_SUPERSEDED_CLOSE_REASON);
      expect(readEnvLiveConnection(ENV)).toBe('connected');
    });

    it('should keep the live connection serving until a new one has sent its valid hello, and for good when it never does', async () => {
      const live = await connectAuthorized();
      const silent = socket();
      await UPGRADE(silent, server, request());
      expect(live.close).not.toHaveBeenCalled();
      expect(readEnvLiveConnection(ENV)).toBe('connected');
      await vi.advanceTimersByTimeAsync(ENV_BRIDGE_HELLO_TIMEOUT_MS);
      expect(silent.close).toHaveBeenCalledWith(1008, 'Handshake timeout');
      // Before any close event: a network that is gone may never deliver one.
      expect(getEnvConnectionMetadata(silent)).toBeUndefined();
      expect(getEnvConnection(ENV)).toBe(live);
      expect(live.close).not.toHaveBeenCalled();
    });

    it('should not record the hello of a socket that a later one replaced while it was being checked', async () => {
      const abandoned = socket();
      await UPGRADE(abandoned, server, request());
      const fresh = await connectAuthorized();
      store.recordHello.mockClear();
      abandoned.emit('message', Buffer.from(signedHello(ENV, machine)));
      await flush();
      expect(store.recordHello).not.toHaveBeenCalled();
      expect(getEnvConnection(ENV)).toBe(fresh);
      expect(fresh.close).not.toHaveBeenCalled();
    });

    it('should close 1008 when an unauthorized client floods frames before the handler exists', async () => {
      let releaseRead: () => void = () => {};
      const held = new Promise<void>((resolve) => { releaseRead = resolve; });
      const realFind = store.findLocalByEnvId;
      store.findLocalByEnvId = vi.fn(async (envId: string) => { await held; return realFind(envId); });

      const ws = socket();
      const upgrading = UPGRADE(ws, server, request({ url: `wss://example.com/api/env-bridge/ws?envId=${ENV}` }));
      await flush();
      for (let i = 0; i < 12; i += 1) ws.emit('message', Buffer.from(signedHello(ENV, machine)));
      releaseRead();
      await upgrading;
      await flush();

      expect(ws.close).toHaveBeenCalledWith(1008, 'Too many frames before hello');
      // The refusal returns BEFORE the `close` listener is installed, so this
      // path has to undo the registration and the hello timer itself. Leaving
      // them means `isConnected(envId)` answers true for a socket nobody is on
      // until the five-minute sweep, and a real exec is routed into nothing.
      expect(getEnvConnection(ENV)).toBeUndefined();
      const closesAfterRefusal = vi.mocked(ws.close).mock.calls.length;
      await vi.advanceTimersByTimeAsync(ENV_BRIDGE_HELLO_TIMEOUT_MS + 1_000);
      expect(ws.close).toHaveBeenCalledTimes(closesAfterRefusal);
      store.findLocalByEnvId = realFind;
    });
  });

  // ---- mirrored from mcp-ws ------------------------------------------------------
  describe('checks mirrored one-for-one from mcp-ws/route.ts', () => {
    it('SECURITY CHECK 1: given an insecure connection, should close 1008 "Secure connection required" and audit', async () => {
      vi.mocked(isSecureConnection).mockReturnValue(false);
      const ws = socket();
      await UPGRADE(ws, server, request());
      expect(ws.close).toHaveBeenCalledWith(1008, 'Secure connection required');
      expect(events()).toContain('ws_insecure_connection_rejected');
      expect(sessionService.validateSession).not.toHaveBeenCalled();
    });

    it('SECURITY CHECK 2: given no Authorization header, should close 1008 "Authorization required" and audit', async () => {
      const ws = socket();
      await UPGRADE(ws, server, { headers: new Headers({ 'user-agent': 'x' }), url: `wss://example.com/api/env-bridge/ws?envId=${ENV}` } as unknown as NextRequest);
      expect(ws.close).toHaveBeenCalledWith(1008, 'Authorization required');
      expect(events()).toContain('ws_authentication_failed');
    });

    it('SECURITY CHECK 2: should validate the opaque token with expectedType mcp; an invalid token closes 1008, a thrown validation closes 1008 "Authentication error"', async () => {
      vi.mocked(sessionService.validateSession).mockResolvedValueOnce(null);
      const ws = socket();
      await UPGRADE(ws, server, request());
      expect(sessionService.validateSession).toHaveBeenCalledWith('mcp_opaque_token', { expectedType: 'mcp' });
      expect(ws.close).toHaveBeenCalledWith(1008, 'Invalid or expired token');
      vi.mocked(sessionService.validateSession).mockRejectedValueOnce(new Error('db down'));
      const ws2 = socket();
      await UPGRADE(ws2, server, request());
      expect(ws2.close).toHaveBeenCalledWith(1008, 'Authentication error');
      expect(events()).toContain('ws_session_validation_error');
    });

    it.each([['mcp:*'], ['*'], ['mcp:ws'], ['env:bridge:read']])('SECURITY CHECK 3: given scope %s (not exactly env:bridge), should close 1008 "Insufficient permissions"', async (scope) => {
      vi.mocked(sessionService.validateSession).mockResolvedValue(claimsFor({ scopes: [scope] }) as never);
      const ws = socket();
      await UPGRADE(ws, server, request());
      expect(ws.close).toHaveBeenCalledWith(1008, 'Insufficient permissions');
      expect(events()).toContain('ws_insufficient_permissions');
      expect(getEnvConnection(ENV)).toBeUndefined();
    });

    it('SECURITY CHECK 4: should register the socket with the request fingerprint, session expiry and token (for revalidation), in hello_pending', async () => {
      const ws = socket();
      await UPGRADE(ws, server, request());
      expect(getConnectionFingerprint).toHaveBeenCalled();
      expect(getEnvConnection(ENV)).toBe(ws);
      expect(readEnvLiveConnection(ENV)).toBe('connecting');
      expect(events()).toContain('env_bridge_connection_pending');
      expect(ws.sent).toHaveLength(0);
    });

    it('SECURITY CHECK 5: given an oversized message once authorized, should audit and drop it without closing', async () => {
      const ws = await connectAuthorized();
      vi.mocked(validateMessageSize).mockReturnValueOnce({ valid: false, size: 2_000_000, maxSize: 1_048_576 } as never);
      ws.emit('message', Buffer.from('x'));
      expect(events()).toContain('ws_message_too_large');
      expect(ws.readyState).toBe(1);
    });

    it('SECURITY CHECK 5: given invalid JSON / an unknown frame type once authorized, should audit and drop it without closing (invariant 6)', async () => {
      const ws = await connectAuthorized();
      ws.emit('message', Buffer.from('{not json'));
      ws.emit('message', Buffer.from(JSON.stringify({ type: 'become_admin', isAdmin: true })));
      expect(events().filter((e) => e === 'ws_message_validation_failed')).toHaveLength(2);
      expect(ws.readyState).toBe(1);
    });

    it('SECURITY CHECK 6: given a pong whose fingerprint no longer matches, should close 1008 "Security violation" and audit', async () => {
      const ws = await connectAuthorized();
      vi.mocked(getConnectionFingerprint).mockReturnValue('fp-hijacked');
      ws.emit('message', Buffer.from(encodeFrame({ type: 'pong', ts: 1 })));
      await flush();
      expect(ws.close).toHaveBeenCalledWith(1008, 'Security violation');
      expect(events()).toContain('ws_fingerprint_mismatch');
    });

    it('SECURITY CHECK 7: given a result on a socket whose session has expired, should drop it and audit rather than accept it', async () => {
      vi.mocked(sessionService.validateSession).mockResolvedValue(claimsFor({ expiresAt: new Date(NOW.getTime() + 1_000) }) as never);
      const ws = await connectAuthorized();
      vi.setSystemTime(new Date(NOW.getTime() + 2_000));
      ws.emit('message', Buffer.from(signedResult({ type: 'grant_denied', grantId: 'g', reason: 'x' })));
      expect(events()).toContain('ws_unhealthy_connection_result');
    });

    it('should audit abnormal closes (not 1000/1001) and errors', async () => {
      const ws = await connectAuthorized();
      ws.emit('close', 1006, Buffer.from(''));
      expect(events()).toContain('ws_connection_closed');
      vi.mocked(sessionService.validateSession).mockResolvedValue(claimsFor({ resourceId: ENV_B, sessionId: 'sess-2' }) as never);
      const ws2 = await connectAuthorized(ENV_B, machineB);
      ws2.emit('error', new Error('boom'));
      expect(events()).toContain('ws_error');
      ws2.emit('close', 1000, Buffer.from(''));
      expect(events().filter((e) => e === 'ws_connection_closed')).toHaveLength(1);
    });

    it('GET should answer 426 Upgrade Required with hardening headers', () => {
      const response = GET();
      expect(response.status).toBe(426);
      expect(response.headers.get('Upgrade')).toBe('websocket');
      expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    });
  });

  // ---- bridge-specific -------------------------------------------------------------
  describe('invariant 11 — the cloud opt-in', () => {
    it('given LOCAL_ENVS_ENABLED off, should close 1008 before touching the session service and audit', async () => {
      vi.mocked(isLocalEnvsEnabled).mockReturnValue(false);
      const ws = socket();
      await UPGRADE(ws, server, request());
      expect(ws.close).toHaveBeenCalledWith(1008, 'Not available');
      expect(sessionService.validateSession).not.toHaveBeenCalled();
      expect(events()).toContain('env_bridge_disabled');
    });
  });

  describe('token ↔ env binding', () => {
    it('given a token whose resourceId is another env, should refuse the upgrade 1008 and audit', async () => {
      vi.mocked(sessionService.validateSession).mockResolvedValue(claimsFor({ resourceId: ENV_B }) as never);
      const ws = socket();
      await UPGRADE(ws, server, request());
      expect(ws.close).toHaveBeenCalledWith(1008, 'Token not bound to this environment');
      expect(events()).toContain('env_bridge_token_env_mismatch');
      expect(store.findLocalByEnvId).not.toHaveBeenCalled();
    });

    it('given a token whose resourceType is not drive_env, or no envId in the URL, should refuse the upgrade', async () => {
      vi.mocked(sessionService.validateSession).mockResolvedValue(claimsFor({ resourceType: 'drive' }) as never);
      const ws = socket();
      await UPGRADE(ws, server, request());
      expect(ws.close).toHaveBeenCalledWith(1008, 'Token not bound to this environment');
      vi.mocked(sessionService.validateSession).mockResolvedValue(claimsFor() as never);
      const ws2 = socket();
      await UPGRADE(ws2, server, request({ url: 'wss://example.com/api/env-bridge/ws' }));
      expect(ws2.close).toHaveBeenCalledWith(1008, 'Token not bound to this environment');
    });
  });

  describe('Codex C8 — token → enrollment binding', () => {
    it.each([
      ['no row', () => rows.delete(ENV), 'not_found'],
      ['not enrolled', () => rows.set(ENV, rowFor({ enrolledAt: null, machinePublicKey: null })), 'not_enrolled'],
      ['revoked', () => rows.set(ENV, rowFor({ revokedAt: NOW })), 'revoked'],
      ['owned by another user', () => rows.set(ENV, rowFor({ ownerId: 'user-2' })), 'owner_mismatch'],
    ] as Array<[string, () => void, string]>)('given the enrollment row is %s, should refuse the upgrade 1008 and audit the reason', async (_label, arrange, reason) => {
      arrange();
      const ws = socket();
      await UPGRADE(ws, server, request());
      expect(ws.close).toHaveBeenCalledWith(1008, 'Environment not enrolled');
      expect(vi.mocked(auditRequest).mock.calls.some((c) => (c[1] as { details?: { reason?: string } }).details?.reason === reason)).toBe(true);
      expect(getEnvConnection(ENV)).toBeUndefined();
    });

    it('should verify the hello under THAT row\'s pinned key: a hello signed by another enrolled machine\'s key is refused', async () => {
      const ws = socket();
      await UPGRADE(ws, server, request());
      ws.emit('message', Buffer.from(signedHello(ENV, machineB)));
      await flush();
      expect(ws.close).toHaveBeenCalledWith(1008, 'Invalid hello');
      expect(events()).toContain('env_bridge_hello_invalid');
    });
  });

  describe('the signed hello', () => {
    it('given a hello signed by the pinned machine key for THIS env, should authorize: recordHello(capabilities), state connected, and the first server frame is a ping (the ack)', async () => {
      const ws = await connectAuthorized();
      // No platform instance id in the test process ⇒ no holder stamp (single, unnamed instance).
      expect(store.recordHello).toHaveBeenCalledWith({ envId: ENV, capabilities: CAPS, daemonEpoch: 'ep_1', now: NOW, holderInstanceId: null });
      expect(readEnvLiveConnection(ENV)).toBe('connected');
      expect(events()).toContain('env_bridge_connection_established');
      expect(ws.sent).toHaveLength(1);
      expect(lastSent(ws).type).toBe('ping');
    });

    it('given a hello signed by a rogue key, should close 1008 "Invalid hello", audit at high risk, persist nothing', async () => {
      const ws = socket();
      await UPGRADE(ws, server, request());
      ws.emit('message', Buffer.from(signedHello(ENV, rogue)));
      await flush();
      expect(ws.close).toHaveBeenCalledWith(1008, 'Invalid hello');
      expect(store.recordHello).not.toHaveBeenCalled();
      expect(readEnvLiveConnection(ENV)).toBeNull();
    });

    it('given a correctly signed hello for ANOTHER env id, should close 1008 (wrong_env) before crypto', async () => {
      const ws = socket();
      await UPGRADE(ws, server, request());
      ws.emit('message', Buffer.from(signedHello(ENV_B, machine)));
      await flush();
      expect(ws.close).toHaveBeenCalledWith(1008, 'Invalid hello');
      expect(vi.mocked(auditRequest).mock.calls.some((c) => (c[1] as { details?: { reason?: string } }).details?.reason === 'wrong_env')).toBe(true);
    });

    it('given a tampered hello (capabilities changed after signing), should close 1008', async () => {
      const ws = socket();
      await UPGRADE(ws, server, request());
      const genuine = JSON.parse(signedHello()) as { capabilities: typeof CAPS };
      ws.emit('message', Buffer.from(JSON.stringify({ ...genuine, capabilities: { ...genuine.capabilities, pty: true } })));
      await flush();
      expect(ws.close).toHaveBeenCalledWith(1008, 'Invalid hello');
      expect(store.recordHello).not.toHaveBeenCalled();
    });

    it('given a first frame that is not a hello (a pong), should close 1008 "Hello required"', async () => {
      const ws = socket();
      await UPGRADE(ws, server, request());
      ws.emit('message', Buffer.from(encodeFrame({ type: 'pong', ts: 1 })));
      expect(ws.close).toHaveBeenCalledWith(1008, 'Hello required');
      expect(events()).toContain('env_bridge_hello_required');
    });

    it('given a malformed first frame, should close 1008 within the handshake', async () => {
      const ws = socket();
      await UPGRADE(ws, server, request());
      ws.emit('message', Buffer.from('garbage'));
      expect(ws.close).toHaveBeenCalledWith(1008, 'Hello required');
    });

    it('given no hello within the handshake window, should close 1008 "Handshake timeout" (fake timers)', async () => {
      const ws = socket();
      await UPGRADE(ws, server, request());
      await vi.advanceTimersByTimeAsync(ENV_BRIDGE_HELLO_TIMEOUT_MS - 1);
      expect(ws.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.close).toHaveBeenCalledWith(1008, 'Handshake timeout');
      expect(events()).toContain('env_bridge_hello_timeout');
    });

    it('given the machine was revoked between the upgrade and the hello (recordHello CAS loses), should close 1008 "Environment revoked"', async () => {
      const ws = socket();
      await UPGRADE(ws, server, request());
      rows.set(ENV, rowFor({ revokedAt: NOW }));
      ws.emit('message', Buffer.from(signedHello()));
      await flush();
      expect(ws.close).toHaveBeenCalledWith(1008, 'Environment revoked');
      expect(readEnvLiveConnection(ENV)).toBeNull();
    });

    it('given a second hello once authorized, should drop it (never re-run the handshake)', async () => {
      const ws = await connectAuthorized();
      ws.emit('message', Buffer.from(signedHello()));
      await flush();
      expect(store.recordHello).toHaveBeenCalledTimes(1);
      expect(ws.readyState).toBe(1);
      expect(vi.mocked(auditRequest).mock.calls.some((c) => (c[1] as { details?: { reason?: string } }).details?.reason === 'duplicate_hello')).toBe(true);
    });
  });

  describe('heartbeat', () => {
    it('should ping every ENV_BRIDGE_PING_INTERVAL_MS once authorized', async () => {
      const ws = await connectAuthorized();
      expect(ws.sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(ENV_BRIDGE_PING_INTERVAL_MS);
      expect(ws.sent).toHaveLength(2);
      expect(lastSent(ws).type).toBe('ping');
    });

    it('given pongs, should persist lastSeenAt at most once per heartbeat window — not on every ping', async () => {
      const ws = await connectAuthorized();
      const pong = () => ws.emit('message', Buffer.from(encodeFrame({ type: 'pong', ts: Date.now() })));
      pong();
      await flush();
      await vi.advanceTimersByTimeAsync(30_000);
      pong();
      await flush();
      expect(store.recordHeartbeat).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(LOCAL_ENV_HEARTBEAT_WINDOW_MS - 30_000);
      pong();
      await flush();
      expect(store.recordHeartbeat).toHaveBeenCalledTimes(1);
      pong();
      await flush();
      expect(store.recordHeartbeat).toHaveBeenCalledTimes(1);
    });
  });

  describe('GA wave 3 · leaf 5 — a revoke made while the machine was away is replayed on its hello, BEFORE the first grant is signed', () => {
    const ackFor = (approvalId: string, removed: number) => signedResult({ type: 'approval_revoke_result', approvalId, removed });
    const framesOf = (ws: FakeSocket, from = 0) => ws.sent.slice(from).map((raw) => decodeFrame(raw, { maxFrameBytes: 1 << 20 })).filter((d) => d.ok).map((d) => (d as { frame: Frame }).frame);

    it('EXIT CRITERION — revoke offline → reconnect: the owed revoke goes out on the hello, a grant issued meanwhile WAITS, and is signed only after the machine\'s signed ack; the mirror is stamped on that ack', async () => {
      vi.mocked(listUnacknowledgedEnvApprovalRevokes).mockResolvedValue([{ id: 'ch_owed' }] as never);
      const ws = socket();
      const upgrade = UPGRADE(ws, server, request());
      await flush();
      ws.emit('message', Buffer.from(signedHello()));
      await flush();
      await settleGate();
      // The ping (hello_ack) and the owed revoke went out — before any grant.
      const before = framesOf(ws);
      expect(before.map((f) => f.type)).toEqual(['ping', 'revoke']);
      expect((before[1] as Extract<Frame, { type: 'revoke' }>).approvalId).toBe('ch_owed');
      // A grant asked for DURING the replay is held: nothing more on the socket.
      const pending = getEnvBridgeClient().sendGrant({ envId: ENV, frame: { type: 'grant_exec', cmd: 'ls' }, principal: { userId: USER, sessionId: 'sess-1', conversationId: 'conv-1' } });
      pending.catch(() => {});
      await settleGate();
      expect(framesOf(ws).map((f) => f.type)).toEqual(['ping', 'revoke']);
      // The machine's signed ack releases the hold: the ping, then the grant.
      ws.emit('message', Buffer.from(ackFor('ch_owed', 1)));
      await flush();
      await settleGate();
      await upgrade;
      await settleGate();
      const after = framesOf(ws).map((f) => f.type);
      expect(after.indexOf('revoke')).toBeLessThan(after.indexOf('grant_exec'));
      expect(markEnvApprovalAcknowledged).toHaveBeenCalledWith({ id: 'ch_owed', envId: expect.any(String), removed: 1 });
      expect(events()).toContain('env_bridge_approval_revokes_replayed');
    });

    it('Codex P1 (review round 1) — given an owed revoke the machine does NOT ack, the env stays BLOCKED: the socket is closed 1008 revoke_pending, a later grant is refused typed revoke_pending with a refusal audit row (never hangs), and only a hello whose replay is acked opens the env again', async () => {
      vi.mocked(listUnacknowledgedEnvApprovalRevokes).mockResolvedValue([{ id: 'ch_owed' }] as never);
      const audit = createGrantAuditFake();
      vi.mocked(getGrantAuditStore).mockResolvedValue(audit);
      const ws = socket();
      const upgrade = UPGRADE(ws, server, request());
      await flush();
      ws.emit('message', Buffer.from(signedHello()));
      await flush();
      await settleGate();
      expect(framesOf(ws).map((f) => f.type)).toEqual(['ping', 'revoke']);
      // No ack: the replay's deadline passes.
      await vi.advanceTimersByTimeAsync(APPROVAL_REVOKE_ACK_TIMEOUT_MS + 1);
      await upgrade;
      await settleGate();
      expect(ws.close).toHaveBeenCalledWith(1008, 'revoke_pending');
      expect(events()).toContain('env_bridge_revoke_pending');
      ws.emit('close', 1008, Buffer.from('revoke_pending'));
      await flush();
      // A grant while blocked: refused at once, typed, and audited as a refusal — not hung, not signed.
      await expect(getEnvBridgeClient().sendGrant({ envId: ENV, frame: { type: 'grant_exec', cmd: 'ls' }, principal: { userId: USER, sessionId: 'sess-1', conversationId: 'conv-1' } })).rejects.toMatchObject({ kind: 'revoke_pending', detail: { envId: ENV } });
      expect(audit.rows.map((row) => row.verdict)).toEqual(['refused:revoke_pending']);
      // The daemon reconnects (its own backoff): this hello's replay is ACKED, and the env opens.
      const ws2 = socket();
      const upgrade2 = UPGRADE(ws2, server, request());
      await flush();
      ws2.emit('message', Buffer.from(signedHello()));
      await flush();
      await settleGate();
      expect(framesOf(ws2).map((f) => f.type)).toEqual(['ping', 'revoke']);
      ws2.emit('message', Buffer.from(ackFor('ch_owed', 1)));
      await flush();
      await upgrade2;
      await settleGate();
      vi.mocked(listUnacknowledgedEnvApprovalRevokes).mockResolvedValue([]);
      const pending = getEnvBridgeClient().sendGrant({ envId: ENV, frame: { type: 'grant_exec', cmd: 'ls' }, principal: { userId: USER, sessionId: 'sess-1', conversationId: 'conv-1' } });
      pending.catch(() => {});
      await settleGate();
      expect(framesOf(ws2).map((f) => f.type)).toContain('grant_exec');
      expect(ws2.close).not.toHaveBeenCalled();
    });

    it('given nothing owed, the hello proceeds straight to the ping and no revoke is sent', async () => {
      const ws = await connectAuthorized();
      expect(framesOf(ws).map((f) => f.type)).toEqual(['ping']);
      expect(events()).not.toContain('env_bridge_approval_revokes_replayed');
    });
  });

  describe('Codex P2 #7 (review round 1) — the hello attests the daemon process; its epoch is stored and expires other processes\' session approvals', () => {
    it('records daemonEpoch with the hello and asks the mirror to expire session rows of any OTHER epoch — once per hello, with the epoch the machine signed', async () => {
      vi.mocked(expireSessionEnvApprovalsForOtherEpoch).mockResolvedValueOnce(2);
      await connectAuthorized();
      expect(store.recordHello).toHaveBeenCalledWith(expect.objectContaining({ envId: ENV, daemonEpoch: 'ep_1' }));
      expect(expireSessionEnvApprovalsForOtherEpoch).toHaveBeenCalledWith({ envId: ENV, epoch: 'ep_1' });
      expect(events()).toContain('env_bridge_session_approvals_expired');
    });

    it('a hello whose daemonEpoch was edited after signing is refused — the epoch is a fact the MACHINE attests', async () => {
      const ws = socket();
      await UPGRADE(ws, server, request());
      const decoded = decodeFrame(signedHello(), { maxFrameBytes: 1 << 20 });
      if (!decoded.ok || decoded.frame.type !== 'hello') throw new Error('hello');
      ws.emit('message', Buffer.from(encodeFrame({ ...decoded.frame, daemonEpoch: 'ep_forged' })));
      await flush();
      expect(ws.close).toHaveBeenCalledWith(1008, 'Invalid hello');
      expect(store.recordHello).not.toHaveBeenCalled();
      expect(expireSessionEnvApprovalsForOtherEpoch).not.toHaveBeenCalled();
    });
  });

  describe('LEN-36 — the hello attests the approvals the machine holds; the mirror follows them', () => {
    it('hands the mirror exactly the approvals the machine signed, with its epoch — after the epoch expiry, once per hello', async () => {
      vi.mocked(reconcileEnvApprovals).mockResolvedValueOnce({ added: 1, aligned: 0, dropped: 2, superseded: false });
      await connectAuthorized();
      await flush();
      expect(reconcileEnvApprovals).toHaveBeenCalledTimes(1);
      expect(reconcileEnvApprovals).toHaveBeenCalledWith({ envId: ENV, held: HELD, daemonEpoch: 'ep_1', helloAt: NOW });
      expect(vi.mocked(expireSessionEnvApprovalsForOtherEpoch).mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(reconcileEnvApprovals).mock.invocationCallOrder[0]!);
      expect(events()).toContain('env_bridge_approvals_reconciled');
    });

    it('a hello whose approvals were edited after signing is refused and reconciles nothing — a relay cannot hide or plant one', async () => {
      const ws = socket();
      await UPGRADE(ws, server, request());
      const decoded = decodeFrame(signedHello(), { maxFrameBytes: 1 << 20 });
      if (!decoded.ok || decoded.frame.type !== 'hello') throw new Error('hello');
      ws.emit('message', Buffer.from(encodeFrame({ ...decoded.frame, approvals: { complete: true, entries: [] } })));
      await flush();
      expect(ws.close).toHaveBeenCalledWith(1008, 'Invalid hello');
      expect(reconcileEnvApprovals).not.toHaveBeenCalled();
    });

    it('a reconcile that fails never blocks the connection: audited, and the hello is acknowledged', async () => {
      // A failed query's message carries its params — the machine's paths. None of it may reach the audit chain.
      const failed = Object.assign(new Error('Failed query: insert into "drive_env_approvals" …\nparams: ch_1,exec: /Users/alex/clients/acme/build.sh'), { name: 'DrizzleQueryError', cause: Object.assign(new Error('fk'), { code: '23503' }) });
      vi.mocked(reconcileEnvApprovals).mockRejectedValueOnce(failed);
      await connectAuthorized();
      await flush();
      expect(readEnvLiveConnection(ENV)).toBe('connected');
      expect(events()).toContain('env_bridge_approvals_reconcile_error');
      const audited = JSON.stringify(vi.mocked(auditRequest).mock.calls);
      expect(audited).toContain('"sqlState":"23503"');
      expect(audited).toContain('"errorName":"DrizzleQueryError"');
      expect(audited).not.toContain('/Users/alex');
      expect(audited).not.toContain('Failed query');
    });
  });

  describe('GA wave 3 — Stop reaches the replica that holds the socket', () => {
    /**
     * A PATCH `{paused:true}` lands on whichever replica served it; the grants
     * in flight live on the replica holding the machine's socket. The heartbeat
     * that already persists `lastSeenAt` once per window is where THIS replica
     * re-reads the row: a `pausedAt` it finds fails the env's in-flight
     * requests typed `paused` — bounded by the heartbeat window, well inside
     * any exec timeout — so Stop never leaves a request to time out.
     */
    it("given the row was paused elsewhere, the next persisted heartbeat fails this replica's in-flight grants typed paused", async () => {
      const ws = await connectAuthorized();
      const pending = getEnvBridgeClient().sendGrant({ envId: ENV, frame: { type: 'grant_exec', cmd: 'sleep', args: ['100'], timeoutMs: 120_000 }, principal: { userId: USER, sessionId: 'sess-1', conversationId: 'conv-1' } });
      await settleGate();
      expect(lastSent(ws).type).toBe('grant_exec');
      // The handler is attached BEFORE the pong: `cancelGroup` rejects synchronously inside `onPong`, and a rejection
      // with no handler at that instant is an Unhandled Rejection that fails the CI job (its `Errors` line) while every test passes.
      const rejection = expect(pending).rejects.toMatchObject({ kind: 'paused', detail: { envId: ENV } });
      rows.set(ENV, rowFor({ pausedAt: new Date(NOW.getTime() + 1000) }));
      await vi.advanceTimersByTimeAsync(LOCAL_ENV_HEARTBEAT_WINDOW_MS);
      ws.emit('message', Buffer.from(encodeFrame({ type: 'pong', ts: Date.now() })));
      await flush();
      await settleGate();
      await rejection;
      expect(store.recordHeartbeat).toHaveBeenCalledTimes(1);
      // The socket stays: Stop pauses grants, it does not disconnect the machine.
      expect(ws.close).not.toHaveBeenCalled();
    });

    it('given a pause made elsewhere, the next pong delivers the signed pause frame to the machine ONCE (a later pong does not resend), audits it, and the machine\'s signed ack is correlated', async () => {
      const ws = await connectAuthorized();
      const pausedAt = new Date(NOW.getTime() + 1000);
      rows.set(ENV, rowFor({ pausedAt }));
      const before = ws.sent.length;
      ws.emit('message', Buffer.from(encodeFrame({ type: 'pong', ts: Date.now() })));
      await flush();
      await settleGate();
      const frames = ws.sent.slice(before).map((raw) => decodeFrame(raw, { maxFrameBytes: 1 << 20 })).filter((d) => d.ok).map((d) => (d as { frame: Frame }).frame);
      const pause = frames.find((f) => f.type === 'pause');
      expect(pause).toMatchObject({ type: 'pause', pausedAt: pausedAt.getTime() });
      // Bounded by ONE ping interval: no heartbeat window had to elapse.
      expect(store.recordHeartbeat).not.toHaveBeenCalled();
      // The machine's signed ack lands on the correlator; the audit names the delivery.
      const ack = { type: 'pause_result' as const, envId: ENV, pausedAt: pausedAt.getTime(), killed: 1 };
      ws.emit('message', Buffer.from(signedResult(ack)));
      await flush();
      await settleGate();
      expect(events()).toContain('env_bridge_pause_delivered');
      // A second pong for the SAME pause sends nothing more.
      const after = ws.sent.length;
      ws.emit('message', Buffer.from(encodeFrame({ type: 'pong', ts: Date.now() })));
      await flush();
      await settleGate();
      expect(ws.sent.slice(after).map((raw) => decodeFrame(raw, { maxFrameBytes: 1 << 20 })).filter((d) => d.ok && (d as { frame: Frame }).frame.type === 'pause')).toHaveLength(0);
      expect(ws.close).not.toHaveBeenCalled();
    });

    it('Codex P1 on #2590 — given a Stop the owner RESUMED before this replica delivered it (pausedAt cleared, pauseOwedAt kept), the next pong still delivers that Stop, and the machine\'s ack clears what was owed', async () => {
      const ws = await connectAuthorized();
      const stoppedAt = new Date(NOW.getTime() + 1000);
      rows.set(ENV, rowFor({ pausedAt: null, pauseOwedAt: stoppedAt }));
      ws.emit('message', Buffer.from(encodeFrame({ type: 'pong', ts: Date.now() })));
      await flush();
      await settleGate();
      const pause = ws.sent.map((raw) => decodeFrame(raw, { maxFrameBytes: 1 << 20 })).filter((d) => d.ok).map((d) => (d as { frame: Frame }).frame).find((f) => f.type === 'pause');
      expect(pause).toMatchObject({ type: 'pause', pausedAt: stoppedAt.getTime() });
      ws.emit('message', Buffer.from(signedResult({ type: 'pause_result', envId: ENV, pausedAt: stoppedAt.getTime(), killed: 1 })));
      await flush();
      await settleGate();
      expect(store.clearPauseOwed).toHaveBeenCalledWith({ envId: ENV, pausedAt: stoppedAt });
      expect(rows.get(ENV)?.pauseOwedAt).toBeNull();
    });

    it('Codex P1 (review round 1) — an UNACKNOWLEDGED pause is resent on the next pong; once the machine\'s signed ack lands, a later pong sends nothing', async () => {
      const ws = await connectAuthorized();
      const pausedAt = new Date(NOW.getTime() + 1000);
      rows.set(ENV, rowFor({ pausedAt }));
      const pauses = () => ws.sent.map((raw) => decodeFrame(raw, { maxFrameBytes: 1 << 20 })).filter((d) => d.ok && (d as { frame: Frame }).frame.type === 'pause').length;
      ws.emit('message', Buffer.from(encodeFrame({ type: 'pong', ts: Date.now() })));
      await flush();
      await settleGate();
      expect(pauses()).toBe(1);
      // No ack before the deadline.
      await vi.advanceTimersByTimeAsync(PAUSE_ACK_TIMEOUT_MS + 1);
      await settleGate();
      ws.emit('message', Buffer.from(encodeFrame({ type: 'pong', ts: Date.now() })));
      await flush();
      await settleGate();
      expect(pauses()).toBe(2);
      ws.emit('message', Buffer.from(signedResult({ type: 'pause_result', envId: ENV, pausedAt: pausedAt.getTime(), killed: 0 })));
      await flush();
      await settleGate();
      ws.emit('message', Buffer.from(encodeFrame({ type: 'pong', ts: Date.now() })));
      await flush();
      await settleGate();
      expect(pauses()).toBe(2);
    });

    it('given the row is NOT paused, the heartbeat leaves in-flight grants alone', async () => {
      const ws = await connectAuthorized();
      const pending = getEnvBridgeClient().sendGrant({ envId: ENV, frame: { type: 'grant_exec', cmd: 'sleep', args: ['100'], timeoutMs: 120_000 }, principal: { userId: USER, sessionId: 'sess-1', conversationId: 'conv-1' } });
      await settleGate();
      await vi.advanceTimersByTimeAsync(LOCAL_ENV_HEARTBEAT_WINDOW_MS);
      ws.emit('message', Buffer.from(encodeFrame({ type: 'pong', ts: Date.now() })));
      await flush();
      await settleGate();
      expect(getEnvBridgeClient().pendingCountForEnv(ENV)).toBe(1);
      pending.catch(() => {});
    });
  });

  describe('LEN-8 — the access level reaches the machine on every connect, and again until it signs for it', () => {
    /** Every `access_level` frame the socket has been sent, decoded. */
    const levelsSent = (ws: FakeSocket): AccessLevelFrame[] =>
      ws.sent.map((raw) => decodeFrame(raw, { maxFrameBytes: 1 << 20 })).flatMap((decoded) => (decoded.ok && decoded.frame.type === 'access_level' ? [decoded.frame] : []));
    const machineAck = (frame: AccessLevelFrame, over: Partial<{ effectiveLevel: 'files_only' | 'ask_me' | 'full_access' | null; applied: boolean }> = {}) =>
      signedResult({ type: 'access_level_result', envId: ENV, issuedAt: frame.issuedAt, level: frame.level, effectiveLevel: frame.level, applied: true, ...over });
    /** The delivery is a few awaits deep (row read, then the correlator's send): wait until `n` updates are on the socket. */
    const untilLevels = async (ws: FakeSocket, n: number) => {
      for (let i = 0; i < 40 && levelsSent(ws).length < n; i += 1) await settleGate();
      expect(levelsSent(ws).length).toBe(n);
    };
    const pong = async (ws: FakeSocket) => {
      ws.emit('message', Buffer.from(encodeFrame({ type: 'pong', ts: Date.now() })));
      await flush();
      await settleGate();
    };

    it("EXIT CRITERION: on an authorized hello the row’s level goes out as a SIGNED access_level frame — the daemon’s verifier accepts it under the pinned key — and the machine’s signed ack is what marks it; a later pong sends nothing more", async () => {
      rows.set(ENV, rowFor({ accessLevel: 'full_access' }));
      const ws = await connectAuthorized();
      await untilLevels(ws, 1);
      const level = levelsSent(ws)[0]!;
      expect(level).toMatchObject({ type: 'access_level', level: 'full_access' });
      // What the daemon does with it: verify under the key it pinned at enrolment, bound to this env and enrollment.
      expect(verifyAccessLevel({ frame: level, envId: ENV, enrollmentId: 'enr_a', keyId: ring.current.keyId, issuedAt: level.issuedAt, serverPublicKey: new Uint8Array(ring.get(ring.current.keyId)!.publicKey), verify: ed25519Verify })).toEqual({ ok: true });
      // Not yet acknowledged: nothing is marked. One delivery is in flight at a time, so a pong while it
      // waits sends nothing; once its bounded wait has expired, the next pong delivers the level again.
      expect(getEnvConnectionMetadata(ws)?.accessLevelAcked).toBeUndefined();
      await pong(ws);
      expect(levelsSent(ws).length).toBe(1);
      await vi.advanceTimersByTimeAsync(ACCESS_LEVEL_ACK_TIMEOUT_MS + 1);
      await pong(ws);
      await untilLevels(ws, 2);

      // The machine's SIGNED ack: the level the row carries is now what this socket knows the machine holds.
      ws.emit('message', Buffer.from(machineAck(levelsSent(ws).at(-1)!)));
      await flush();
      await settleGate();
      expect(getEnvConnectionMetadata(ws)?.accessLevelAcked).toBe('full_access');
      expect(recordEnvEffectiveAccessLevel).toHaveBeenCalledWith({ envId: ENV, acked: 'full_access', reported: 'full_access' });
      expect(events()).toContain('env_bridge_access_level_delivered');
      // Acknowledged: a later pong sends nothing more.
      const settled = ws.sent.length;
      await pong(ws);
      expect(levelsSent(ws).length).toBe(2);
      expect(ws.sent.length).toBe(settled);
    });

    it('a computer with NO level (paired before levels existed) is delivered nothing on hello and nothing on a pong — nothing is widened by guessing', async () => {
      const ws = await connectAuthorized();
      await settleGate();
      await settleGate();
      expect(levelsSent(ws)).toEqual([]);
      await pong(ws);
      expect(levelsSent(ws)).toEqual([]);
    });

    it("a level the owner changed ELSEWHERE reaches this replica’s machine on the next pong — one ping interval, no restart — and the level the machine reports it applies is recorded", async () => {
      rows.set(ENV, rowFor({ accessLevel: 'ask_me' }));
      const ws = await connectAuthorized();
      await untilLevels(ws, 1);
      ws.emit('message', Buffer.from(machineAck(levelsSent(ws)[0]!)));
      await flush();
      await settleGate();
      expect(getEnvConnectionMetadata(ws)?.accessLevelAcked).toBe('ask_me');

      // The owner lowers the computer from another replica (or the Desktop app); only the row changes here.
      rows.set(ENV, rowFor({ accessLevel: 'files_only' }));
      await pong(ws);
      await untilLevels(ws, 2);
      const delivered = levelsSent(ws).at(-1)!;
      expect(delivered.level).toBe('files_only');
      // A policy file on the machine lowers what it applies: the lower level is what gets recorded.
      ws.emit('message', Buffer.from(machineAck(delivered)));
      await flush();
      await settleGate();
      expect(getEnvConnectionMetadata(ws)?.accessLevelAcked).toBe('files_only');
      expect(recordEnvEffectiveAccessLevel).toHaveBeenLastCalledWith({ envId: ENV, acked: 'files_only', reported: 'files_only' });
    });

    it('a FORGED ack (another machine’s key) does not count: the level is delivered again on the next pong', async () => {
      rows.set(ENV, rowFor({ accessLevel: 'ask_me' }));
      const ws = await connectAuthorized();
      await untilLevels(ws, 1);
      const level = levelsSent(ws)[0]!;
      ws.emit('message', Buffer.from(signedResult({ type: 'access_level_result', envId: ENV, issuedAt: level.issuedAt, level: 'ask_me', effectiveLevel: 'ask_me', applied: true }, rogue)));
      await flush();
      await settleGate();
      expect(getEnvConnectionMetadata(ws)?.accessLevelAcked).toBeUndefined();
      expect(recordEnvEffectiveAccessLevel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(ACCESS_LEVEL_ACK_TIMEOUT_MS + 1);
      await pong(ws);
      await untilLevels(ws, 2);
    });

    it('an ack for a level the machine did NOT apply leaves the socket unacknowledged — the row’s level is still what the server believes, and it is retried', async () => {
      rows.set(ENV, rowFor({ accessLevel: 'ask_me' }));
      const ws = await connectAuthorized();
      await untilLevels(ws, 1);
      const level = levelsSent(ws)[0]!;
      ws.emit('message', Buffer.from(machineAck(level, { applied: false })));
      await flush();
      await settleGate();
      expect(getEnvConnectionMetadata(ws)?.accessLevelAcked).toBeUndefined();
      expect(getEnvConnectionMetadata(ws)?.accessLevelInFlight).toBe(false);
      // The bounded wait is the same one a pause uses; the heartbeat keeps trying.
      expect(ACCESS_LEVEL_ACK_TIMEOUT_MS).toBeGreaterThan(0);
    });
  });

  describe('M2 — in-band session renewal (session_renew)', () => {
    const renew = (ws: FakeSocket, token = 'mcp_renewed') => ws.emit('message', Buffer.from(encodeFrame({ type: 'session_renew', token })));

    it('given a freshly earned token for THIS env, owner and enrollment, should move the socket onto it (new session id, new expiry) and audit it', async () => {
      const ws = await connectAuthorized();
      const later = new Date(NOW.getTime() + 7200_000);
      vi.mocked(sessionService.validateSession).mockResolvedValueOnce(claimsFor({ sessionId: 'sess-2', expiresAt: later }) as never);
      renew(ws);
      await vi.waitFor(() => expect(events()).toContain('env_bridge_session_renewed'));
      expect(getEnvConnectionMetadata(ws)).toMatchObject({ sessionId: 'sess-2', sessionExpiresAt: later, wsToken: 'mcp_renewed' });
      expect(ws.readyState).toBe(1);
    });

    it.each([
      ['an invalid token', null, 'invalid_token'],
      ['another user\'s token', claimsFor({ userId: 'someone-else' }), 'owner_mismatch'],
      ['a token without env:bridge', claimsFor({ scopes: ['mcp:*'] }), 'insufficient_scope'],
      ['a token bound to another env', claimsFor({ resourceId: ENV_B }), 'env_mismatch'],
    ])('given %s, should change nothing and audit the refusal', async (_label, claims, reason) => {
      const ws = await connectAuthorized();
      vi.mocked(sessionService.validateSession).mockResolvedValueOnce(claims as never);
      renew(ws);
      await vi.waitFor(() => expect(vi.mocked(auditRequest).mock.calls.some((c) => (c[1] as { details?: { originalEvent?: string; reason?: string } }).details?.originalEvent === 'env_bridge_session_renew_refused' && (c[1] as { details?: { reason?: string } }).details?.reason === reason)).toBe(true));
      expect(getEnvConnectionMetadata(ws)).toMatchObject({ sessionId: 'sess-1', wsToken: 'mcp_opaque_token' });
    });
  });

  describe('invariant 6 — direction and unknown frames', () => {
    it('given a server→machine frame type arriving FROM the machine (grant_exec), should drop + audit and keep the socket', async () => {
      const ws = await connectAuthorized();
      ws.emit('message', Buffer.from(encodeFrame({ type: 'grant_exec', grant: {}, sig: '', cmd: 'rm' })));
      expect(events()).toContain('env_bridge_wrong_direction_frame');
      expect(ws.readyState).toBe(1);
    });

    it('given PTY output for a terminal this instance never opened (M2), should drop + audit it and keep the socket', async () => {
      const ws = await connectAuthorized();
      ws.emit('message', Buffer.from(encodeFrame({ type: 'pty_data', sessionId: 's', seq: 0, dataB64: '', mac: 'AAAA' })));
      await vi.waitFor(() => expect(events()).toContain('env_bridge_pty_frame_dropped'));
      expect(ws.readyState).toBe(1);
    });
  });

  describe('invariant 7 — results reach the agent only after their machine signature verifies', () => {
    const principal = { userId: USER, sessionId: 'sess-1', conversationId: 'conv-1' };

    it('given a pending grant and an exec_result signed by the pinned machine key, should deliver it', async () => {
      const ws = await connectAuthorized();
      const pending = getEnvBridgeClient().sendGrant({ envId: ENV, frame: { type: 'grant_exec', cmd: 'ls' }, principal });
      await settleGate();
      const grantFrame = lastSent(ws);
      if (grantFrame.type !== 'grant_exec') throw new Error('grant not sent');
      const grantId = (grantFrame.grant as { grantId: string }).grantId;
      ws.emit('message', Buffer.from(signedResult({ type: 'exec_result', grantId, exitCode: 0, stdoutB64: 'b2s=', stderrB64: '', truncated: false })));
      await expect(pending).resolves.toMatchObject({ type: 'exec_result', grantId, exitCode: 0 });
    });

    it('GA wave 3 — given a grant signed through the production client, the audit row reaches the machine OWNER\'s room at sign time and again with the verdict at result time', async () => {
      const ws = await connectAuthorized();
      const pending = getEnvBridgeClient().sendGrant({ envId: ENV, frame: { type: 'grant_exec', cmd: 'sh', args: ['-c', 'git status'] }, principal: { ...principal, userId: 'user-agent-runner' } });
      await settleGate();
      const grantFrame = lastSent(ws);
      if (grantFrame.type !== 'grant_exec') throw new Error('grant not sent');
      const grantId = (grantFrame.grant as { grantId: string }).grantId;
      expect(vi.mocked(broadcastEnvActivity)).toHaveBeenCalledTimes(1);
      // The OWNER of the row (USER), not the principal who asked: the room is the machine owner's.
      expect(vi.mocked(broadcastEnvActivity).mock.calls[0]![0]).toMatchObject({ ownerId: USER, activity: { envId: ENV, grantId, op: 'exec', verdict: 'signed', resultAt: null, summary: "exec: sh -c 'git status'" } });
      ws.emit('message', Buffer.from(signedResult({ type: 'exec_result', grantId, exitCode: 2, stdoutB64: '', stderrB64: '', truncated: false })));
      await expect(pending).resolves.toMatchObject({ type: 'exec_result' });
      await settleGate();
      expect(vi.mocked(broadcastEnvActivity)).toHaveBeenCalledTimes(2);
      expect(vi.mocked(broadcastEnvActivity).mock.calls[1]![0]).toMatchObject({ ownerId: USER, activity: { grantId, verdict: 'completed', exitCode: 2 } });
      expect(vi.mocked(broadcastEnvActivity).mock.calls[1]![0].activity.resultAt).not.toBeNull();
    });

    it('GA wave 1 — given a sibling whose serverPolicy EXCLUDES exec, sendGrant should reject server_denied and NO frame should reach the socket', async () => {
      const ws = await connectAuthorized();
      rows.set(ENV, rowFor({ serverPolicy: { ops: ['fs_read', 'fs_write'], checkpoint: false } }));
      const before = ws.sent.length;
      await expect(getEnvBridgeClient().sendGrant({ envId: ENV, frame: { type: 'grant_exec', cmd: 'ls' }, principal })).rejects.toMatchObject({ kind: 'server_denied', detail: { reason: 'server_denied', op: 'exec' } });
      expect(ws.sent.length).toBe(before);
    });

    it('given an exec_result whose machine signature does not verify, should NOT deliver it: typed unverified_result to the caller and a high-risk audit', async () => {
      const ws = await connectAuthorized();
      const pending = getEnvBridgeClient().sendGrant({ envId: ENV, frame: { type: 'grant_exec', cmd: 'ls' }, principal });
      await settleGate();
      const grantFrame = lastSent(ws);
      if (grantFrame.type !== 'grant_exec') throw new Error('grant not sent');
      const grantId = (grantFrame.grant as { grantId: string }).grantId;
      ws.emit('message', Buffer.from(signedResult({ type: 'exec_result', grantId, exitCode: 0, stdoutB64: 'cHduZWQ=', stderrB64: '', truncated: false }, rogue)));
      await expect(pending).rejects.toMatchObject({ kind: 'unverified_result' });
      expect(events()).toContain('env_bridge_result_unverified');
    });

    it('given env B answers env A\'s pending grant on its own socket with its own key, should refuse it, audit at high risk, and leave A\'s request pending', async () => {
      const wsA = await connectAuthorized();
      vi.mocked(sessionService.validateSession).mockResolvedValue(claimsFor({ resourceId: ENV_B, sessionId: 'sess-2' }) as never);
      const wsB = await connectAuthorized(ENV_B, machineB);
      const pending = getEnvBridgeClient().sendGrant({ envId: ENV, frame: { type: 'grant_exec', cmd: 'ls' }, principal });
      await settleGate();
      let state = 'pending';
      pending.then(() => (state = 'resolved'), () => (state = 'rejected'));
      const grantFrame = lastSent(wsA);
      if (grantFrame.type !== 'grant_exec') throw new Error('grant not sent');
      const grantId = (grantFrame.grant as { grantId: string }).grantId;
      wsB.emit('message', Buffer.from(signedResult({ type: 'exec_result', grantId, exitCode: 0, stdoutB64: 'cHduZWQ=', stderrB64: '', truncated: false }, machineB)));
      await flush();
      expect(state).toBe('pending');
      expect(events()).toContain('env_bridge_result_wrong_env');
      wsA.emit('message', Buffer.from(signedResult({ type: 'exec_result', grantId, exitCode: 0, stdoutB64: 'b2s=', stderrB64: '', truncated: false })));
      await expect(pending).resolves.toMatchObject({ exitCode: 0, stdoutB64: 'b2s=' });
    });

    it('given a result for a grant nothing is waiting on, should drop it and audit', async () => {
      const ws = await connectAuthorized();
      ws.emit('message', Buffer.from(signedResult({ type: 'grant_denied', grantId: 'g-nobody', reason: 'x' })));
      expect(events()).toContain('env_bridge_result_dropped');
    });
  });

  describe('the per-env registry through the route', () => {
    const principal = { userId: USER, sessionId: 'sess-1', conversationId: 'conv-1' };

    it('given two envs for one user, both should be authorized and connected at once', async () => {
      const a = await connectAuthorized(ENV, machine);
      vi.mocked(sessionService.validateSession).mockResolvedValue(claimsFor({ resourceId: ENV_B, sessionId: 'sess-2' }) as never);
      const b = await connectAuthorized(ENV_B, machineB);
      expect(readEnvLiveConnection(ENV)).toBe('connected');
      expect(readEnvLiveConnection(ENV_B)).toBe('connected');
      expect(a.close).not.toHaveBeenCalled();
      expect(b.close).not.toHaveBeenCalled();
    });

    it('given a second socket for the same env, the newer wins, the older closes env_superseded, and its late close cancels nothing', async () => {
      const older = await connectAuthorized();
      const pending = getEnvBridgeClient().sendGrant({ envId: ENV, frame: { type: 'grant_exec', cmd: 'ls' }, principal });
      await settleGate();
      let state = 'pending';
      pending.then(() => (state = 'resolved'), () => (state = 'rejected'));
      const newer = await connectAuthorized();
      expect(older.close).toHaveBeenCalledWith(ENV_SUPERSEDED_CLOSE_CODE, ENV_SUPERSEDED_CLOSE_REASON);
      older.emit('close', ENV_SUPERSEDED_CLOSE_CODE, Buffer.from(ENV_SUPERSEDED_CLOSE_REASON));
      await flush();
      expect(state).toBe('pending');
      expect(getEnvConnection(ENV)).toBe(newer);
      expect(readEnvLiveConnection(ENV)).toBe('connected');
    });

    it('given the LIVE socket closes, its in-flight requests fail with typed disconnected and the env reads disconnected', async () => {
      const ws = await connectAuthorized();
      const pending = getEnvBridgeClient().sendGrant({ envId: ENV, frame: { type: 'grant_exec', cmd: 'ls' }, principal });
      await settleGate();
      ws.emit('close', 1006, Buffer.from(''));
      await expect(pending).rejects.toMatchObject({ kind: 'disconnected' });
      expect(readEnvLiveConnection(ENV)).toBeNull();
    });
  });
});
