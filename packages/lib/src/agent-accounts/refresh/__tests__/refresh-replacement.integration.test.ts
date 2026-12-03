import { createHash, createHmac, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AccountId, CredentialVersion, PolicyVersion, TenantId } from '@pagespace/db/schema/agent-accounts';
import type { AgentPageId, GrantId, Nonce, PresenterKeyId, UserId } from '../../grant';
import type { PinnedHttpsClient, SendOutcome } from '../../executor/pinned-https-client';
import { refreshPresentation } from '../../executor/refresh-presentation';
import { createConsentLedgerRepository } from '../../store/consent-ledger-repository';
import { digestPlaneScope } from '../../store/digest-plane-scope';
import type { InfisicalClient, InfisicalSecretRecord } from '../../store/infisical-client';
import { migratePlaneMetadata, readPlaneMigrationSources } from '../../store/plane-metadata/plane-metadata-migrate';
import { createPlaneMetadataRepository } from '../../store/plane-metadata-repository';
import { createInfisicalStoreAdapter } from '../../store/store-adapter-infisical';
import type { PlaneBindings, PlaneScope, WriteDigestKey } from '../../store/store-adapter';
import { OAUTH_PROVIDER_ENDPOINTS } from '../oauth-provider-endpoints';
import { createRefreshAttemptRepository } from '../refresh-attempt-repository';
import { createRefreshWorker, type OAuth2Ref } from '../refresh-worker';

const url = process.env.PLANE_REFRESH_TEST_DATABASE_URL ?? process.env.PLANE_METADATA_DEV_URL;
const schema = `refresh_replacement_${randomUUID().replace(/-/g, '')}`;
const hash = (value: Uint8Array) => createHash('sha3-256').update(value).digest('hex');
const google = OAUTH_PROVIDER_ENDPOINTS.google!;
const response = (status: number, body: object): SendOutcome => ({
  kind: 'response', status, body: new TextEncoder().encode(JSON.stringify(body)), headers: [], truncated: false,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { resolve, promise };
}

// The adapter, version CAS and attempt ledger are real. The vault and Google transport use synthetic material.
describe.skipIf(!url)('refresh against actual credential replacement', () => {
  let admin: Pool;
  let pool: Pool;
  let handoff: ReturnType<typeof fixture>;
  let handoffVersion: CredentialVersion;

  beforeAll(async () => {
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    const migrations = readPlaneMigrationSources();
    expect(await migratePlaneMetadata({ pool, sources: migrations.slice(0, 2) })).toMatchObject({ ok: true });
    await pool.query("INSERT INTO agent_account_secret_versions (tenant_id, account_id, kind, current_version) VALUES ('user:owner', 'migrating', 'oauth2', 4)");
    await pool.query("INSERT INTO agent_account_refresh_attempts VALUES ('user:owner', 'migrating', 100, 5, NULL, true)");
    handoff = fixture();
    handoffVersion = await handoff.put('handoff-old-refresh');
    expect(await migratePlaneMetadata({ pool, sources: migrations })).toMatchObject({ ok: true });
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  function fixture() {
    const secrets = new Map<string, InfisicalSecretRecord>();
    const write: InfisicalClient['updateSecret'] = async ({ secretKey, secretValue, secretComment }) => {
      const version = (secrets.get(secretKey)?.version ?? 0) + 1;
      secrets.set(secretKey, { version, secretValue, secretComment });
      return { ok: true, version };
    };
    const metadata = createPlaneMetadataRepository({ pool });
    const store = createInfisicalStoreAdapter({
      metadata, advisoryLockPool: metadata.advisoryLockPool, hash,
      writeDigestKey: new Uint8Array(32) as WriteDigestKey,
      hmac: (key, value) => createHmac('sha3-256', key).update(value).digest('hex'),
      now: Date.now, resolveProject: async () => ({ projectId: 'test' }),
      resolveCredentials: async () => ({ clientId: 'test', clientSecret: 'test' }),
      consentPublicKey: new Uint8Array(), verify: () => false, consentLedger: createConsentLedgerRepository({ pool }),
      infisical: {
        createSecret: write, updateSecret: write,
        getSecret: async ({ secretKey }) => {
          const secret = secrets.get(secretKey);
          return secret ? { ok: true, secret } : { ok: false, reason: 'not_found' };
        },
        deleteSecret: async ({ secretKey }) => secrets.delete(secretKey) ? { ok: true } : { ok: false, reason: 'not_found' },
      },
    });
    const ref: OAuth2Ref = { tenantId: 'drive:home' as TenantId, accountId: randomUUID() as AccountId, kind: 'oauth2' };
    const consenters = { kind: 'pinned' as const, userIds: ['owner' as UserId] };
    const scope: PlaneScope = {
      providerSlug: 'google', allowedOrigins: [], auxiliaryOrigins: [], resourceRestrictions: {}, boundAgentPageIds: ['imago' as AgentPageId],
      approvalPolicy: null, sessionHttpEnabled: false,
    };
    const bindings: PlaneBindings = {
      tenantId: ref.tenantId, ownerRef: { kind: 'agent_page', agentPageId: 'imago', driveId: 'home' }, kind: 'oauth2', allowedOrigins: [],
      policyVersion: 1 as PolicyVersion, policyDigest: digestPlaneScope({ scope, hash }),
    };
    const identity = { tenantId: ref.tenantId, identityId: 'test', blastRadius: 'tenant' as const };
    const attempts = createRefreshAttemptRepository({ pool });
    const markNeedsReauth = vi.fn(async () => true);
    const send = vi.fn<PinnedHttpsClient['send']>().mockResolvedValue(response(200, { access_token: 'refreshed-access' }));
    const worker = createRefreshWorker({
      store, identityFor: async () => ({ ...identity, channel: 'refresh-worker' }),
      currentVersion: async () => (await metadata.read(ref))?.currentVersion ?? null,
      resolveRefreshable: ({ version }) => store.resolve({
        ref, version, identity: { ...identity, channel: 'refresh-worker' },
        grant: refreshPresentation({
          ref, version, bindings, hash, now: Date.now(), presenterKeyId: 'test' as PresenterKeyId,
          grantId: randomUUID() as GrantId, nonce: randomUUID() as Nonce,
        }),
      }),
      attempts, advisoryLockPool: metadata.advisoryLockPool, network: { send }, registry: OAUTH_PROVIDER_ENDPOINTS,
      clientFor: () => ({ clientId: 'test', clientSecret: 'test' }),
      now: Date.now, marginMs: 60_000, accounts: { markNeedsReauth, advanceCredentialVersion: async () => true },
    });

    async function put(refreshToken: string, expectedVersion: Parameters<typeof store.put>[0]['expectedVersion'] = null, accessExpiresAt = 0) {
      const outcome = await store.put({
        ref, expectedVersion, bindings, scope, consenters, identity: { ...identity, channel: 'ingress' },
        material: { kind: 'oauth2', material: {
          refreshToken, accessToken: `access-for-${refreshToken}`, accessExpiresAt, scopes: [],
          issuer: google.issuer, tokenEndpoint: google.tokenEndpoint,
        } },
      });
      if (!outcome.ok) throw new Error(outcome.reason);
      return outcome.version;
    }

    return { ref, bindings, attempts, send, markNeedsReauth, put, worker, metadata, scope, consenters };
  }

  it('refreshes an expired replacement after the original credential exhausted its grant', async () => {
    const { ref, bindings, send, markNeedsReauth, attempts, put, worker, metadata, scope, consenters } = fixture();
    const old = await put('old-refresh');
    send.mockResolvedValueOnce(response(400, { error: 'invalid_grant' }));
    expect(await worker.ensureFresh({ ref, version: old, providerSlug: 'google', bindings })).toEqual({ ok: false, reason: 'needs_reauth' });
    expect(markNeedsReauth).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: old }));
    await attempts.write({ ref, version: old, fact: { at: Date.now(), consecutiveFailures: 5, retryAt: null, rotationReplayed: true } });

    const replacement = await put('replacement-refresh', old);
    const outcome = await worker.ensureFresh({ ref, version: replacement, providerSlug: 'google', bindings });
    expect(outcome).toMatchObject({ ok: true, refreshed: true, version: replacement + 1 });
    expect(await metadata.read(ref)).toMatchObject({ bindings, scope, consenters });
    expect(new TextDecoder().decode(send.mock.calls[1]?.[0]?.body)).toContain('refresh_token=replacement-refresh');
  });

  it('migrates existing failures to the credential version they apply to', async () => {
    const attempts = createRefreshAttemptRepository({ pool });
    const ref: OAuth2Ref = { tenantId: 'user:owner' as TenantId, accountId: 'migrating' as AccountId, kind: 'oauth2' };
    expect(await attempts.read(ref, 4 as CredentialVersion)).toMatchObject({ consecutiveFailures: 5, rotationReplayed: true });
    expect(await attempts.read(ref, 5 as CredentialVersion)).toBeNull();
  });

  it('honors an old worker Retry-After written after migration only for the unchanged credential', async () => {
    const { ref, bindings, attempts, send, put, worker } = handoff;
    const at = Date.now();
    const retryAt = at + 120_000;
    await pool.query(
      'INSERT INTO agent_account_refresh_attempts VALUES ($1, $2, $3, 1, $4, false)',
      [ref.tenantId, ref.accountId, at, retryAt],
    );
    expect(await attempts.read(ref, handoffVersion)).toMatchObject({ retryAt });
    expect(await worker.ensureFresh({ ref, version: handoffVersion, providerSlug: 'google', bindings })).toEqual({ ok: false, reason: 'backoff' });
    expect(send).not.toHaveBeenCalled();
    await attempts.write({ ref, version: handoffVersion, fact: { at: at + 1, consecutiveFailures: 1, retryAt: at + 30_000, rotationReplayed: false } });
    expect(await attempts.read(ref, handoffVersion)).toMatchObject({ retryAt });

    const replacement = await put('handoff-replacement-refresh', handoffVersion);
    await pool.query(
      'UPDATE agent_account_refresh_attempts SET attempt_at = $3, retry_at = $4 WHERE tenant_id = $1 AND account_id = $2',
      [ref.tenantId, ref.accountId, Date.now(), retryAt + 120_000],
    );
    expect(await attempts.read(ref, replacement)).toBeNull();
    expect(await worker.ensureFresh({ ref, version: replacement, providerSlug: 'google', bindings })).toMatchObject({ ok: true, refreshed: true });
    expect(new TextDecoder().decode(send.mock.calls[0]?.[0]?.body)).toContain('refresh_token=handoff-replacement-refresh');
  });

  it.each([
    ['rejection', response(400, { error: 'invalid_grant' })],
    ['success', response(200, { access_token: 'old-access' })],
  ])('ignores a late %s of the old token and preserves newer attempt state', async (_case, oldResponse) => {
    const { ref, bindings, send, markNeedsReauth, attempts, put, worker } = fixture();
    const old = await put('old-refresh');
    const sent = deferred<void>();
    const reply = deferred<SendOutcome>();
    send.mockImplementationOnce(async () => { sent.resolve(); return reply.promise; });
    const oldRefresh = worker.ensureFresh({ ref, version: old, providerSlug: 'google', bindings });
    await sent.promise;

    const replacement = await put('replacement-refresh', old, Date.now() + 120_000);
    const next = await worker.ensureFresh({ ref, version: replacement, providerSlug: 'google', bindings });
    expect(next).toMatchObject({ ok: true, refreshed: false, material: { accessToken: 'access-for-replacement-refresh' } });
    const newFact = { at: Date.now(), consecutiveFailures: 1, retryAt: null, rotationReplayed: false };
    await attempts.write({ ref, version: replacement, fact: newFact });
    reply.resolve(oldResponse);

    expect(await oldRefresh).toEqual({ ok: false, reason: 'version_conflict' });
    expect(markNeedsReauth).not.toHaveBeenCalled();
    // Even a write delayed past the worker's version check cannot overwrite or clear the newer ledger row.
    await attempts.write({ ref, version: old, fact: { ...newFact, rotationReplayed: true } });
    await attempts.write({ ref, version: old, fact: null });
    expect(await attempts.read(ref, replacement)).toEqual(newFact);

    const expired = await put('next-replacement-refresh', replacement);
    expect(await worker.ensureFresh({ ref, version: expired, providerSlug: 'google', bindings })).toMatchObject({ ok: true, refreshed: true });
  });
});
