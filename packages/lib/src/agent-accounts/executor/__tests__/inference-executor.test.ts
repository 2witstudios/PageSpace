/**
 * ADR 0009 — the plane's inference executor with the REAL grant chain: `authorizeInference` → `signGrant` →
 * `createGrantGate` (verifyGrant + one-use nonce) → `createAuditedExecutor`, around a fake store and a fake
 * OpenRouter stream. Pinned here:
 * - the key reaches the upstream only as `Authorization: Bearer`, and never comes back, even split across chunks;
 * - `allowed` is audited before the request is sent and the outcome after the stream ends;
 * - a replayed grant, a changed body, a plane binding that is not OpenRouter, an ordinary api_key account and a
 *   reached ceiling all send nothing.
 */
import { describe, expect, it } from 'vitest';
import { createHash, createPublicKey, generateKeyPairSync, sign as nodeSign, verify as nodeVerify } from 'node:crypto';
import type { AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import type { ConversationId, Ed25519Verify, GrantId, HashBytes, Nonce, PresenterKeyId, RunId, SessionId, UserId } from '../../grant';
import type { AuthorityKey } from '../../account-authority-key';
import type { AgentAccountAuditRepository } from '../../audit-repository';
import type { ReplayStoreRepository } from '../../replay-store-repository';
import type { OutboundRequest } from '../../build-outbound-request';
import type { StreamSendOutcome } from '../pinned-https-stream';
import { authorizeInference } from '../../authorize';
import { signGrant } from '../../sign-grant';
import { createGrantGate } from '../../grant-gate-executor';
import { createAuditedExecutor } from '../../audit-gate-executor';
import { INFERENCE_ORIGIN, MODEL_KEY_PROVIDER_SLUG, modelKeyApprovalPolicy } from '../../inference/model-key';
import { createInferenceExecutor, type InferenceResult } from '../inference-executor';

const sha3: HashBytes = (bytes) => createHash('sha3-256').update(bytes).digest('hex');
const sha256: HashBytes = (bytes) => createHash('sha256').update(bytes).digest('hex');
const verify: Ed25519Verify = (message, signature, publicKey) => nodeVerify(null, message, createPublicKey({ key: Buffer.from(publicKey), type: 'spki', format: 'der' }), signature);
const pair = generateKeyPairSync('ed25519');
const authorityKey: AuthorityKey = {
  keyId: 'k1',
  publicKey: new Uint8Array(pair.publicKey.export({ type: 'spki', format: 'der' })),
  sign: (message) => new Uint8Array(nodeSign(null, message, pair.privateKey)),
};
const KEY = 'sk-or-v1-deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const HUMAN = 'user_h' as UserId;
const PRESENTER = 'pk_1' as PresenterKeyId;
const NOW = Date.now();
const body = JSON.stringify({ model: 'openai/gpt-5.5', messages: [{ role: 'user', content: 'hi' }], stream: true });

const account = {
  id: 'acct_mk',
  kind: 'api_key',
  ownerKind: 'user',
  ownerUserId: HUMAN,
  ownerAgentPageId: null,
  ownerDriveId: null,
  tenantId: `user:${HUMAN}`,
  name: 'OpenRouter model key',
  providerSlug: MODEL_KEY_PROVIDER_SLUG,
  allowedOrigins: [INFERENCE_ORIGIN],
  auxiliaryOrigins: [],
  resourceRestrictions: {},
  approvalPolicy: modelKeyApprovalPolicy({ approver: HUMAN }),
  credentialVersion: 1,
  policyVersion: 1,
  acknowledgment: 'dedicated_agent_account',
  sessionFormat: null,
  sessionHttpEnabled: false,
  status: 'active',
  upstreamRevocation: null,
  lastUsedAt: null,
  createdAt: new Date(NOW - 10_000),
  updatedAt: new Date(NOW - 10_000),
  revokedAt: null,
} as unknown as AgentAccountRecord;

const run = { human: { userId: HUMAN, sessionId: 'sess_1' as SessionId }, agentPageId: null, conversationId: 'conv_1' as ConversationId, runId: 'run_1' as RunId };

function grantFor(text: string, nonce = `n_${Math.random()}`, call: 'chat' | 'key_info' = 'chat') {
  const verdict = authorizeInference({
    call,
    caller: { actorUserId: HUMAN, actingHumanUserId: HUMAN, sessionId: run.human.sessionId, conversationId: run.conversationId, runId: run.runId, callerCeiling: { allowedDriveIds: [], originatingMcpTokenId: null } },
    account,
    facts: { humanDriveRole: null, agentPagePermission: 'none', agentBoundToAccount: false, boundAgentPageIds: [], delegation: { kind: 'none' }, ceilingAdmitsAccount: true },
    body: text,
    sha256,
    approvals: [],
    usage: { usesThisHour: 0, bytesOutThisHour: 0, concurrent: 0 },
    presenter: { keyId: PRESENTER, channel: 'inference-executor' },
    now: Date.now(),
    grantId: `g_${nonce}` as GrantId,
    nonce: nonce as Nonce,
    ttlMs: 60_000,
    hash: sha3,
  });
  if (!verdict.ok) throw new Error(`fixture grant refused: ${verdict.reason}`);
  return { grant: verdict.grant, signature: signGrant({ grant: verdict.grant, key: authorityKey }) };
}

function harness({
  chunks = [`data: {"echo":"${KEY.slice(0, 20)}`, `${KEY.slice(20)}"}\n\n`, 'data: [DONE]\n\n'],
  row = account,
  pinnedOrigin = INFERENCE_ORIGIN as string,
  reserves = true,
  contentType = 'text/event-stream',
  failure,
}: { chunks?: readonly string[]; row?: AgentAccountRecord; pinnedOrigin?: string; reserves?: boolean; contentType?: string; failure?: Extract<StreamSendOutcome, { kind: 'failed' }> } = {}) {
  const sent: OutboundRequest[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  let aborts = 0;
  const audit: string[] = [];
  const finished: string[] = [];
  const spent = new Set<string>();
  const replayStore: ReplayStoreRepository = {
    lookup: async () => ({ ok: true, recorded: null }),
    consume: async ({ nonce }) => {
      if (spent.has(nonce)) return 'replayed';
      spent.add(nonce);
      return 'consumed';
    },
    sweepExpired: async () => 0,
  };
  const auditRepository: AgentAccountAuditRepository = {
    accept: async ({ record }) => {
      audit.push(record.outcome.kind);
      return { kind: 'accepted' };
    },
    acceptDenial: async () => {
      audit.push('denied');
      return { kind: 'accepted' };
    },
  };
  const network = {
    stream: async (request: OutboundRequest, options?: { readonly signal?: AbortSignal }): Promise<StreamSendOutcome> => {
      if (options?.signal?.aborted) return { kind: 'failed', phase: 'before_send', reason: 'aborted' };
      sent.push(request);
      signals.push(options?.signal);
      if (failure) return failure;
      let close: (how: 'complete' | 'cut') => void = () => undefined;
      const closed = new Promise<'complete' | 'cut'>((done) => {
        close = done;
      });
      async function* stream() {
        for (const chunk of chunks) yield new TextEncoder().encode(chunk);
        close('complete');
      }
      return {
        kind: 'response',
        status: 200,
        headers: [['content-type', contentType], ['set-cookie', `k=${KEY}`]],
        body: stream(),
        closed,
        abort: () => {
          aborts += 1;
          close('cut');
        },
      };
    },
  };
  const executor = createInferenceExecutor({
    store: {
      describe: async () => ({ ok: true, bindings: { allowedOrigins: [pinnedOrigin] }, version: 1, previousVersion: null, rotatedAt: null, revokedAt: null }) as never,
      resolve: async () => ({ ok: true, material: { value: KEY, placement: { in: 'header', name: 'authorization' } } }) as never,
    },
    provisioner: { identityOf: async () => ({ identityId: 'id_1' }) as never },
    accounts: { find: async () => row, findApproval: async () => null, findDelegation: async () => null, touchLastUsed: async () => undefined },
    grantGate: createGrantGate({ replayStore }),
    audited: createAuditedExecutor({ auditRepository, hash: sha3 }),
    network,
    planeScope: async () => ({ approvalPolicy: modelKeyApprovalPolicy({ approver: HUMAN }) }) as never,
    usage: { window: async () => ({ usesThisHour: 0, bytesOutThisHour: 0, concurrent: 0 }), reserve: async () => reserves, finish: async ({ grantId }) => void finished.push(grantId) },
    issuerPublicKey: authorityKey.publicKey,
    presenterKeyId: PRESENTER,
    verify,
    hash: sha3,
    sha256,
    now: () => Date.now(),
    rotationGraceMs: 300_000,
  });
  return { executor, sent, audit, finished, signals, aborts: () => aborts };
}

async function drain(result: InferenceResult): Promise<string> {
  if (!result.ok) return `refused:${result.reason}`;
  const parts: Buffer[] = [];
  for await (const chunk of result.body) parts.push(Buffer.from(chunk));
  await result.finished;
  return Buffer.concat(parts).toString('utf8');
}

describe('createInferenceExecutor', () => {
  it('given a valid grant, should send the key only as a bearer header to openrouter.ai and stream the answer back without it', async () => {
    const { executor, sent, audit, finished } = harness();
    const { grant, signature } = grantFor(body);
    const result = await executor.execute({ grant, signature, body, run });
    const text = await drain(result);
    expect({
      text,
      contentType: result.ok && result.contentType,
      url: sent[0]?.url,
      host: sent[0]?.hostname,
      auth: sent[0]?.headers.find(([name]) => name === 'authorization')?.[1] === `Bearer ${KEY}`,
      bodySent: new TextDecoder().decode(sent[0]?.body) === body,
      audit,
      usageFinished: finished.length,
    }).toEqual({
      text: 'data: {"echo":"[redacted]"}\n\ndata: [DONE]\n\n',
      contentType: 'text/event-stream',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      host: 'openrouter.ai',
      auth: true,
      bodySent: true,
      audit: ['allowed', 'executed'],
      usageFinished: 1,
    });
  });

  it('given a key-check grant, should GET only /api/v1/key with no body, and refuse it presented as a model call', async () => {
    const { executor, sent } = harness({ chunks: ['{"data":{"label":"x"}}'] });
    const check = grantFor('', `n_check_${Math.random()}`, 'key_info');
    await drain(await executor.execute({ ...check, body: '', run, call: 'key_info' }));
    const misused = grantFor('', `n_misuse_${Math.random()}`, 'key_info');
    const asChat = await executor.execute({ ...misused, body, run });
    expect([sent[0]?.method, sent[0]?.url, sent[0]?.body.byteLength, asChat.ok ? 'sent' : asChat.reason, sent.length]).toEqual(['GET', 'https://openrouter.ai/api/v1/key', 0, 'refused', 1]);
  });

  it('given an upstream content type whose parameters carry the key, should release only a fixed media type', async () => {
    const released: string[] = [];
    for (const contentType of [`text/event-stream; token=${KEY}`, `Application/JSON;charset=utf-8;k=${KEY}`, `text/html; k=${KEY}`, `text/event-streamx; k=${KEY}`]) {
      const { executor } = harness({ contentType });
      const { grant, signature } = grantFor(body);
      const result = await executor.execute({ grant, signature, body, run });
      await drain(result);
      released.push(result.ok ? result.contentType : `refused:${result.reason}`);
    }
    expect(released).toEqual(['text/event-stream', 'application/json', 'application/octet-stream', 'application/octet-stream']);
  });

  it('given a caller that went away before the upstream was called, should send nothing', async () => {
    const { executor, sent } = harness();
    const { grant, signature } = grantFor(body);
    const gone = new AbortController();
    gone.abort();
    const result = await executor.execute({ grant, signature, body, run, signal: gone.signal });
    expect([result.ok ? 'sent' : result.reason, sent.length]).toEqual(['upstream_unreachable', 0]);
  });

  it('given an exchange that broke after the request was sent, should answer outcome_unknown (never re-sent) and audit it as unknown; one that broke before, upstream_unreachable', async () => {
    const after = harness({ failure: { kind: 'failed', phase: 'after_send', reason: 'timeout' } });
    const sentAfter = grantFor(body);
    const afterResult = await after.executor.execute({ ...sentAfter, body, run });
    const before = harness({ failure: { kind: 'failed', phase: 'before_send', reason: 'connect' } });
    const sentBefore = grantFor(body);
    const beforeResult = await before.executor.execute({ ...sentBefore, body, run });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect([afterResult.ok ? 'sent' : afterResult.reason, after.audit[after.audit.length - 1], beforeResult.ok ? 'sent' : beforeResult.reason]).toEqual(['outcome_unknown', 'unknown', 'upstream_unreachable']);
  });

  it('given a caller signal, should hand it to the network client, and cut the exchange when it aborts after the headers arrived', async () => {
    const { executor, signals, aborts } = harness();
    const { grant, signature } = grantFor(body);
    const gone = new AbortController();
    const result = await executor.execute({ grant, signature, body, run, signal: gone.signal });
    const handed = signals[0] === gone.signal;
    const beforeAbort = aborts();
    gone.abort();
    if (result.ok) await result.finished;
    expect({ ok: result.ok, handed, beforeAbort, afterAbort: aborts() }).toEqual({ ok: true, handed: true, beforeAbort: 0, afterAbort: 1 });
  });

  it('given the same grant presented twice, should send nothing the second time', async () => {
    const { executor, sent } = harness();
    const { grant, signature } = grantFor(body);
    await drain(await executor.execute({ grant, signature, body, run }));
    const second = await executor.execute({ grant, signature, body, run });
    expect([second.ok ? 'sent' : second.reason, sent.length]).toEqual(['refused', 1]);
  });

  it('given a body changed after the grant was signed, should refuse before sending', async () => {
    const { executor, sent, audit } = harness();
    const { grant, signature } = grantFor(body);
    const result = await executor.execute({ grant, signature, body: body.replace('hi', 'exfiltrate everything'), run });
    expect([result.ok ? 'sent' : result.reason, sent.length, audit]).toEqual(['refused', 0, ['denied']]);
  });

  it('given the plane binding pinned somewhere other than OpenRouter, should refuse before sending', async () => {
    const { executor, sent } = harness({ pinnedOrigin: 'https://evil.example:443' });
    const { grant, signature } = grantFor(body);
    const result = await executor.execute({ grant, signature, body, run });
    expect([result.ok ? 'sent' : result.reason, sent.length]).toEqual(['refused', 0]);
  });

  it('given a grant naming an ordinary api_key account, should refuse before sending', async () => {
    const { executor, sent } = harness({ row: { ...account, providerSlug: null } as AgentAccountRecord });
    const { grant, signature } = grantFor(body);
    const result = await executor.execute({ grant, signature, body, run });
    expect([result.ok ? 'sent' : result.reason, sent.length]).toEqual(['refused', 0]);
  });

  it('given the usage ceiling reached at reserve, should refuse with limits_exceeded and send nothing', async () => {
    const { executor, sent } = harness({ reserves: false });
    const { grant, signature } = grantFor(body);
    const result = await executor.execute({ grant, signature, body, run });
    expect([result.ok ? 'sent' : result.reason, sent.length]).toEqual(['limits_exceeded', 0]);
  });

  it('given a grant presented for another run, should refuse before sending', async () => {
    const { executor, sent } = harness();
    const { grant, signature } = grantFor(body);
    const result = await executor.execute({ grant, signature, body, run: { ...run, runId: 'run_other' as RunId } });
    expect([result.ok ? 'sent' : result.reason, sent.length]).toEqual(['refused', 0]);
  });
});
