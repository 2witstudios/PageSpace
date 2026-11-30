/**
 * The plane's website-login executor over in-memory facts and a REAL grant verifier (slice 4). The same
 * path the end-to-end suite drives against Infisical, without it: a grant the authority signed for one
 * login is verified, burned once, audited, and answered with the login sealed to the browser worker's
 * one-time key — the plane's stored sites inside it, the password nowhere else.
 */
import { describe, it } from 'vitest';
import { createHash, createHmac, createPublicKey, generateKeyPairSync, sign as nodeSign, verify as nodeVerify } from 'node:crypto';
import type { AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import type { AgentPageId, ApprovalId, ConversationId, Ed25519Verify, GrantId, HashBytes, Nonce, PresenterKeyId, RunId, SessionId, UserId } from '../../grant';
import type { AuditedExecutor } from '../../audit-gate-executor';
import type { ReplayStoreRepository } from '../../replay-store-repository';
import { assert } from '../../password/__tests__/riteway';
import { authorizeBrowserLogin, authorize } from '../../authorize';
import { signGrant } from '../../sign-grant';
import { planeBindingsFor } from '../../plane-bindings-for';
import { createGrantGate } from '../../grant-gate-executor';
import { createBrowserFillExecutor, type BrowserFillExecutorDeps } from '../browser-fill-executor';
import { generateFillKey, openFill } from '../../password/fill-seal';
import { encodeBase32, encodeTotpSecret } from '../../password/totp';

const sha3: HashBytes = (bytes) => createHash('sha3-256').update(bytes).digest('hex');
const sha256: HashBytes = (bytes) => createHash('sha256').update(bytes).digest('hex');
const verify: Ed25519Verify = (message, signature, publicKey) => nodeVerify(null, message, createPublicKey({ key: Buffer.from(publicKey), type: 'spki', format: 'der' }), signature);
const NOW = 1_800_000_000_000;
const HUMAN = 'user_h' as UserId;
const PRESENTER = 'exec_key_1' as PresenterKeyId;
const PASSWORD = 'pw-canary-0123456789';
const SITES = ['https://login.shop.example:443', 'https://shop.example:443'];

const pair = generateKeyPairSync('ed25519');
const authorityKey = { keyId: 'k1', publicKey: new Uint8Array(pair.publicKey.export({ type: 'spki', format: 'der' })), sign: (message: Uint8Array) => new Uint8Array(nodeSign(null, message, pair.privateKey)) };

const row = {
  id: 'acct_login',
  kind: 'password',
  ownerKind: 'agent_page',
  ownerUserId: null,
  ownerAgentPageId: 'page_a',
  ownerDriveId: 'drive_1',
  tenantId: 'drive:drive_1',
  name: 'Shop',
  providerSlug: null,
  allowedOrigins: SITES,
  auxiliaryOrigins: [],
  resourceRestrictions: {},
  approvalPolicy: null,
  credentialVersion: 1,
  policyVersion: 1,
  acknowledgment: 'dedicated_agent_account',
  sessionFormat: null,
  sessionHttpEnabled: false,
  status: 'active',
  upstreamRevocation: null,
  lastUsedAt: null,
  publicKey: null,
  loginName: 'agent',
  createdAt: new Date(NOW - 10_000),
  updatedAt: new Date(NOW - 10_000),
  revokedAt: null,
} as unknown as AgentAccountRecord;

const caller = {
  actorUserId: HUMAN,
  actingHumanUserId: HUMAN,
  sessionId: 'sess_1' as SessionId,
  agentPageId: 'page_a' as AgentPageId,
  conversationId: 'conv_1' as ConversationId,
  runId: 'run_1' as RunId,
  callerCeiling: { allowedDriveIds: [], originatingMcpTokenId: null },
};
const facts = { humanDriveRole: 'MEMBER' as const, agentPagePermission: 'edit' as const, agentBoundToAccount: false, boundAgentPageIds: [], delegation: { kind: 'live_session' as const }, ceilingAdmitsAccount: true };
const run = { human: { userId: HUMAN, sessionId: 'sess_1' as SessionId }, agentPageId: 'page_a' as AgentPageId, conversationId: 'conv_1' as ConversationId, runId: 'run_1' as RunId };

/** A grant for one login, signed, with the approval it consumed. */
function signedLogin({ grantId = 'grant_1', origin = 'https://shop.example' }: { readonly grantId?: string; readonly origin?: string } = {}) {
  const asked = authorizeBrowserLogin({ caller, account: row, facts, approvals: [], usage: { usesThisHour: 0, bytesOutThisHour: 0, concurrent: 0 }, presenter: { keyId: PRESENTER, channel: 'browser-worker' }, now: NOW, grantId: grantId as GrantId, nonce: `nonce_${grantId}` as Nonce, ttlMs: 60_000, hash: sha3, sha256, origin });
  if (asked.ok || asked.reason !== 'approval_required') throw new Error('expected approval_required');
  const approval = { approvalId: 'appr_1' as ApprovalId, accountId: row.id, requestDigest: asked.digest, expiresAt: NOW + 60_000, consumed: false, steppedUp: true };
  const granted = authorizeBrowserLogin({ caller, account: row, facts, approvals: [approval], usage: { usesThisHour: 0, bytesOutThisHour: 0, concurrent: 0 }, presenter: { keyId: PRESENTER, channel: 'browser-worker' }, now: NOW, grantId: grantId as GrantId, nonce: `nonce_${grantId}` as Nonce, ttlMs: 60_000, hash: sha3, sha256, origin });
  if (!granted.ok) throw new Error(granted.reason);
  return { grant: granted.grant, signature: signGrant({ grant: granted.grant, key: authorityKey }), approval: { approvalId: approval.approvalId, accountId: row.id, requestDigest: asked.digest, consumedByGrantId: granted.grant.grantId, expiresAt: approval.expiresAt, steppedUp: true } };
}

function harness({ planeSites = SITES, recordOutcome = true, period = 30, steppedUp = true, totpSecret }: { readonly planeSites?: readonly string[]; readonly recordOutcome?: boolean; readonly period?: number; readonly steppedUp?: boolean; readonly totpSecret?: string } = {}) {
  const spent = new Set<string>();
  const replayStore: ReplayStoreRepository = {
    lookup: async ({ nonce }) => ({ ok: true, recorded: spent.has(nonce) ? ({ grantId: 'x', expiresAt: NOW + 1 } as never) : null }),
    consume: async ({ nonce }) => (spent.has(nonce) ? 'replayed' : (spent.add(nonce), 'consumed')),
    sweepExpired: async () => 0,
  };
  const audit: string[] = [];
  const audited: AuditedExecutor = {
    execute: async ({ act }) => {
      audit.push('allowed');
      const outcome = await act();
      audit.push(JSON.stringify(outcome));
      return { ok: true, outcome, outcomeRecorded: recordOutcome };
    },
    recordDenial: async ({ reason }) => {
      audit.push(`denied:${reason}`);
      return { ok: true };
    },
  };
  const { bindings } = planeBindingsFor({ row, boundAgentPageIds: [], hash: sha3 });
  const resolved: string[] = [];
  const { approval } = signedLogin();
  const deps: BrowserFillExecutorDeps = {
    store: {
      describe: async () => ({ ok: true, kind: 'password', version: 1 as never, previousVersion: null, bindings: { ...bindings, allowedOrigins: planeSites as never }, consenters: { kind: 'pinned', userIds: [HUMAN] }, createdAt: NOW, rotatedAt: null, revokedAt: null }),
      resolve: (async (input: { readonly identity: { readonly channel: string } }) => {
        resolved.push(input.identity.channel);
        return { ok: true, kind: 'password', version: 1, material: { username: 'agent', password: PASSWORD, totpSecret: totpSecret ?? encodeTotpSecret({ secret: encodeBase32(new TextEncoder().encode('12345678901234567890')), algorithm: 'SHA1', digits: 6, period }) } };
      }) as never,
    },
    provisioner: { identityOf: async () => ({ identityId: 'ident_1' }) as never },
    accounts: { find: async () => row, findApproval: async () => ({ ...approval, steppedUp }), findDelegation: async () => null, touchLastUsed: async () => undefined },
    grantGate: createGrantGate({ replayStore }),
    audited,
    issuerPublicKey: authorityKey.publicKey,
    presenterKeyId: PRESENTER,
    verify,
    hash: sha3,
    sha256,
    totpHmac: ({ algorithm, key, message }) => new Uint8Array(createHmac(algorithm.toLowerCase(), key).update(message).digest()),
    now: () => NOW,
    rotationGraceMs: 300_000,
  };
  return { executor: createBrowserFillExecutor(deps), audit, resolved };
}

describe('createBrowserFillExecutor', () => {
  it('given an approved login grant, should resolve as browser-worker and seal the login with the PLANE’s sites to the worker key only', async () => {
    const { executor, audit, resolved } = harness();
    const { grant, signature } = signedLogin();
    const worker = generateFillKey();
    const result = await executor.execute({ grant, signature, origin: 'https://shop.example', sealTo: worker.key, run });
    const opened = result.ok ? openFill({ sealed: result.sealed, fillId: worker.key.fillId, publicKey: worker.key.publicKey, privateKey: worker.privateKey }) : null;
    assert({
      given: 'a verified, approved login',
      should: 'resolve on the browser-worker channel, seal the password, its sites and three TOTP codes, and keep the password out of the answer and the audit',
      actual: {
        ok: result.ok,
        resolved,
        opened: opened && { username: opened.username, password: opened.password === PASSWORD, origin: opened.origin, sites: opened.allowedOrigins, codes: opened.totp.length, exp: opened.exp, forUserId: opened.forUserId },
        answerLeaks: JSON.stringify(result).includes(PASSWORD),
        auditLeaks: audit.some((line) => line.includes(PASSWORD)),
      },
      expected: { ok: true, resolved: ['browser-worker'], opened: { username: 'agent', password: true, origin: 'https://shop.example:443', sites: SITES, codes: 4, exp: NOW + 60_000, forUserId: HUMAN }, answerLeaks: false, auditLeaks: false },
    });
  });

  it('given a site with a 15-second TOTP period, should seal enough codes to outlast the sealed login', async () => {
    const { executor } = harness({ period: 15 });
    const { grant, signature } = signedLogin();
    const worker = generateFillKey();
    const result = await executor.execute({ grant, signature, origin: 'https://shop.example', sealTo: worker.key, run });
    const opened = result.ok ? openFill({ sealed: result.sealed, fillId: worker.key.fillId, publicKey: worker.key.publicKey, privateKey: worker.privateKey }) : null;
    assert({
      given: '15 s steps and a 60 s sealed login',
      should: 'seal codes valid until at least the login expires',
      actual: opened !== null && opened.totp.length > 0 && opened.totp[opened.totp.length - 1]!.until >= opened.exp,
      expected: true,
    });
  });

  it('given the same grant presented twice, should seal nothing the second time', async () => {
    const { executor, resolved } = harness();
    const { grant, signature } = signedLogin();
    const first = await executor.execute({ grant, signature, origin: 'https://shop.example', sealTo: generateFillKey().key, run });
    const second = await executor.execute({ grant, signature, origin: 'https://shop.example', sealTo: generateFillKey().key, run });
    assert({ given: 'a replayed grant', should: 'refuse it and resolve once', actual: [first.ok, second, resolved.length], expected: [true, { ok: false, reason: 'refused' }, 1] });
  });

  it('given a login for a site the PLANE does not store (the row was widened), should refuse before resolving', async () => {
    const { executor, resolved, audit } = harness({ planeSites: ['https://shop.example:443'] });
    const { grant, signature } = signedLogin({ origin: 'https://login.shop.example' });
    const result = await executor.execute({ grant, signature, origin: 'https://login.shop.example', sealTo: generateFillKey().key, run });
    assert({ given: 'login.shop.example missing from the plane’s sites', should: 'refuse with nothing resolved', actual: [result, resolved, audit], expected: [{ ok: false, reason: 'refused' }, [], ['denied:digest_mismatch']] });
  });

  it('given a grant whose site differs from the login asked for, should refuse (the digest covers the site)', async () => {
    const { executor, resolved } = harness();
    const { grant, signature } = signedLogin({ origin: 'https://shop.example' });
    const result = await executor.execute({ grant, signature, origin: 'https://login.shop.example', sealTo: generateFillKey().key, run });
    assert({ given: 'a grant for shop.example presented for login.shop.example', should: 'refuse', actual: [result, resolved.length], expected: [{ ok: false, reason: 'refused' }, 0] });
  });

  it('given an HTTP-executor grant for the website login, should refuse it — a password is the browser worker’s alone', async () => {
    const { executor, resolved } = harness();
    const http = authorize({ caller, account: { ...row, kind: 'api_key' } as AgentAccountRecord, facts, approvals: [], usage: { usesThisHour: 0, bytesOutThisHour: 0, concurrent: 0 }, presenter: { keyId: PRESENTER, channel: 'http-executor' }, now: NOW, grantId: 'grant_http' as GrantId, nonce: 'nonce_http' as Nonce, ttlMs: 60_000, hash: sha3, request: { channel: 'http-executor', method: 'GET', url: 'https://shop.example/', headers: {}, body: new Uint8Array(0) }, registry: [] });
    if (http.ok || http.reason !== 'approval_required') throw new Error('expected approval_required');
    const forged = { ...signedLogin().grant, aud: 'http-executor' as const, presenter: { keyId: PRESENTER, channel: 'http-executor' as const } };
    const result = await executor.execute({ grant: forged, signature: signGrant({ grant: forged, key: authorityKey }), origin: 'https://shop.example', sealTo: generateFillKey().key, run });
    assert({ given: 'a signed grant whose audience is the HTTP executor', should: 'refuse with nothing resolved', actual: [result, resolved.length], expected: [{ ok: false, reason: 'refused' }, 0] });
  });

  it('given a grant claiming a standing policy for the login, should refuse — logging in is never standing', async () => {
    const { executor, resolved } = harness();
    const policy = { ...signedLogin().grant, approvalId: 'policy' as const };
    const result = await executor.execute({ grant: policy, signature: signGrant({ grant: policy, key: authorityKey }), origin: 'https://shop.example', sealTo: generateFillKey().key, run });
    assert({ given: 'approvalId policy', should: 'refuse', actual: [result, resolved.length], expected: [{ ok: false, reason: 'refused' }, 0] });
  });

  it('given an approval row the approver never stepped up for, should refuse — the plane re-checks a privileged approval', async () => {
    const { executor, resolved, audit } = harness({ steppedUp: false });
    const { grant, signature } = signedLogin();
    const result = await executor.execute({ grant, signature, origin: 'https://shop.example', sealTo: generateFillKey().key, run });
    assert({ given: 'a signed grant over an approval without step-up', should: 'refuse with nothing resolved', actual: [result, resolved.length, audit], expected: [{ ok: false, reason: 'refused' }, 0, ['denied:approval_mismatch']] });
  });

  it('given a stored TOTP setup the plane cannot read at all, should refuse rather than seal the login without its codes', async () => {
    const { executor } = harness({ totpSecret: 'otpauth://totp/x?secret=!!!' });
    const { grant, signature } = signedLogin();
    const result = await executor.execute({ grant, signature, origin: 'https://shop.example', sealTo: generateFillKey().key, run });
    assert({ given: 'an unreadable stored seed', should: 'be credential_unavailable', actual: result, expected: { ok: false, reason: 'credential_unavailable' } });
  });

  it('given an audit chain that did not record the release, should hand out nothing', async () => {
    const { executor } = harness({ recordOutcome: false });
    const { grant, signature } = signedLogin();
    const result = await executor.execute({ grant, signature, origin: 'https://shop.example', sealTo: generateFillKey().key, run });
    assert({ given: 'outcomeRecorded false', should: 'be outcome_unrecorded with no sealed login', actual: result, expected: { ok: false, reason: 'outcome_unrecorded' } });
  });
});
