/**
 * `startCredentialPlane` — wires the credential plane process (L2·G2; ADR 0005
 * §3.4, §7) from its parsed configuration and listens. I/O only.
 *
 * The plane is the ONLY process that holds: the per-tenant Infisical
 * provisioner credential, the plane metadata DB, the pending-write HMAC key,
 * and (minted per operation, in memory) the tenant identities' client
 * secrets. It also reaches the main DB for the facts it compares against the
 * signed grant, the grant-nonce ledger and the audit chain.
 *
 * NOT exported from any `packages/lib` subpath (ADR 0005 F13): the web process
 * cannot import the plane; it reaches it over HTTP with `createPlaneClient`.
 * Run with `bun run --filter @pagespace/lib credential-plane`.
 */
import { createServer, type Server } from 'node:http';
import { lookup } from 'node:dns/promises';
import { createHash, createHmac, createPublicKey, verify as nodeVerify } from 'node:crypto';
import { Pool } from 'pg';
import { db, getAdvisoryLockPool, pool as mainDbPool } from '@pagespace/db/db';
import { findMissingPlaneMainDbPrivileges } from './plane-main-db-privileges';
import type { Ed25519Verify, HashBytes } from '../grant';
import type { PlaneConfig } from './parse-plane-env';
import { isPublicIp } from '../../security/web-fetch-ssrf';
import { createSecurityAuditRepository } from '../../audit/security-audit-repository';
import { createInfisicalClient } from '../store/infisical-client';
import { createPlaneMetadataRepository } from '../store/plane-metadata-repository';
import { createInfisicalStoreAdapter } from '../store/store-adapter-infisical';
import { createConsentLedgerRepository } from '../store/consent-ledger-repository';
import { createUsageLedgerRepository } from '../store/usage-ledger-repository';
import { createInfisicalTenantProvisioner } from '../store/infisical-tenant-provisioner-client';
import { createReplayStoreRepository } from '../replay-store-repository';
import { createGrantGate } from '../grant-gate-executor';
import { createAgentAccountAuditRepository } from '../audit-repository';
import { createAuditedExecutor } from '../audit-gate-executor';
import { createAgentAccountRepository } from '../agent-account-repository';
import { createPinnedHttpsClient, DEFAULT_PINNED_HTTPS_LIMITS } from './pinned-https-client';
import { createHttpRequestExecutor } from './http-request-executor';
import { createPlaneRequestHandler } from './plane-http-adapter';
import { sweepAbandonedModelKeys, sweepOrphanedRefs } from './plane-orphan-sweep-worker';
import { createModelKeyCleanupRepository } from '../model-key-cleanup-repository';
import { createAccountChangeLock } from '../account-change-lock';
import { hmacSha3_256 } from './plane-crypto';
import { OAUTH_PROVIDER_ENDPOINTS } from '../refresh/oauth-provider-endpoints';
import { AGENT_ACCOUNT_OPERATIONS } from '../registry/google-operations';
import { createPlaneRefreshWorker } from './plane-refresh';
import { createSshClient } from './ssh-client';
import { createSshCommandExecutor } from './ssh-command-executor';
import { createInferenceExecutor } from './inference-executor';
import { createPinnedHttpsStreamClient } from './pinned-https-stream';
import { createBrowserFillExecutor } from './browser-fill-executor';
import { createBrowserSessionExecutor } from './browser-session-executor';
import { deriveCaptureKey } from '../password/session-seal';
import type { TotpHmac } from '../password/totp';

const sha3: HashBytes = (bytes) => createHash('sha3-256').update(bytes).digest('hex');
const sha256: HashBytes = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** RFC 6238 HMACs. SHA-1/256/512 HMACs run under Bun; only SHA3's does not (plane-crypto.ts). */
const totpHmac: TotpHmac = ({ algorithm, key, message }) => new Uint8Array(createHmac(algorithm.toLowerCase(), key).update(message).digest());
const verifyEd25519: Ed25519Verify = (message, signature, publicKey) => {
  try {
    return nodeVerify(null, message, createPublicKey({ key: Buffer.from(publicKey), type: 'spki', format: 'der' }), signature);
  } catch {
    return false;
  }
};
/** What the executor may release toward a model, per response. */
const MAX_RELEASED_BODY_BYTES = 256 * 1024;
const DNS_TIMEOUT_MS = 5_000;
const ORPHAN_SWEEP_INTERVAL_MS = 30 * 60_000;


/** The plane's main-DB role lacks a privilege its code needs; the missing GRANTs were written to stderr. */
class PlaneGrantDriftError extends Error {
  constructor() {
    super('credential_plane is missing main-DB privileges');
    this.name = 'PlaneGrantDriftError';
  }
}

/**
 * Refuse to start when the main-DB role lacks a privilege the plane queries with (ADR 0005 §10b): otherwise the first
 * request that needs it fails with "permission denied" deep inside a route, as every model-key save did when
 * `model_key_cleanup_refs` was never granted. A probe that cannot run at all (the database unreachable) is logged and
 * does not block the start: the plane's own requests then fail and say so.
 */
async function checkMainDbPrivileges(): Promise<void> {
  const checked = await findMissingPlaneMainDbPrivileges((sql, params) => mainDbPool.query(sql, [...params]));
  if (!checked.ok) {
    process.stderr.write(`credential-plane: could not check main-DB privileges (${checked.error}); starting anyway\n`);
    return;
  }
  if (checked.missing.length === 0) return;
  for (const grant of checked.missing) process.stderr.write(`credential-plane: missing main-DB privilege: ${grant}; apply PageSpace-Deploy fly/plane-main-db-role.sql\n`);
  throw new PlaneGrantDriftError();
}

export async function startCredentialPlane({ config }: { readonly config: PlaneConfig }): Promise<Server> {
  await checkMainDbPrivileges();
  const metadataPool = new Pool({ connectionString: config.metadataDatabaseUrl });
  const metadata = createPlaneMetadataRepository({ pool: metadataPool as never });
  const provisioner = createInfisicalTenantProvisioner({ baseUrl: config.infisicalUrl, organizationId: config.infisicalOrgId, auth: config.provisioner, pool: metadataPool, advisoryLockPool: metadata.advisoryLockPool });
  const store = createInfisicalStoreAdapter({
    infisical: createInfisicalClient({ baseUrl: config.infisicalUrl, environment: config.infisicalEnvironment }),
    metadata,
    advisoryLockPool: metadata.advisoryLockPool,
    resolveProject: (tenantId) => provisioner.projectOf(tenantId),
    resolveCredentials: (input) => provisioner.credentialsFor(input),
    hash: sha3,
    writeDigestKey: config.writeDigestKey,
    // Never createHmac('sha3-256'): Bun, the plane's runtime, rejects that digest (plane-crypto.ts).
    hmac: hmacSha3_256,
    now: () => Date.now(),
    consentPublicKey: config.consentPublicKey ?? new Uint8Array(0),
    verify: verifyEd25519,
    consentLedger: createConsentLedgerRepository({ pool: metadataPool }),
  });
  const usage = createUsageLedgerRepository({ pool: metadataPool });
  const network = createPinnedHttpsClient({
    // DNS gets its own deadline: the pinned client's timer starts only at connect (review HIGH-2).
    resolveHost: async (hostname) => {
      const answers = await Promise.race([
        lookup(hostname, { all: true, verbatim: true }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('dns timeout')), DNS_TIMEOUT_MS)),
      ]);
      return answers.map((answer) => ({ address: answer.address, family: answer.family === 6 ? 6 : 4 }));
    },
    isPublic: isPublicIp,
    limits: DEFAULT_PINNED_HTTPS_LIMITS,
  });
  const refresh = createPlaneRefreshWorker({
    store,
    metadata,
    advisoryLockPool: metadata.advisoryLockPool,
    metadataPool,
    provisioner,
    accounts: createAgentAccountRepository({ db }),
    network,
    endpoints: OAUTH_PROVIDER_ENDPOINTS,
    clientFor: (providerSlug) => config.oauthClients[providerSlug] ?? null,
    presenterKeyId: config.presenterKeyId,
    hash: sha3,
    now: () => Date.now(),
  });
  const executor = createHttpRequestExecutor({
    store,
    provisioner,
    accounts: createAgentAccountRepository({ db }),
    grantGate: createGrantGate({ replayStore: createReplayStoreRepository({ db }) }),
    audited: createAuditedExecutor({ auditRepository: createAgentAccountAuditRepository({ appendPath: createSecurityAuditRepository({ db }) }), hash: sha3 }),
    planeScope: (ref) => metadata.read(ref).then((facts) => facts?.scope ?? null),
    usage,
    refresh,
    network,
    registry: AGENT_ACCOUNT_OPERATIONS,
    issuerPublicKey: config.authorityPublicKey,
    presenterKeyId: config.presenterKeyId,
    verify: verifyEd25519,
    hash: sha3,
    sha256,
    now: () => Date.now(),
    rotationGraceMs: 300_000,
    maxReleasedBodyBytes: MAX_RELEASED_BODY_BYTES,
  });
  const resolveHost = async (hostname: string) => {
    const answers = await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('dns timeout')), DNS_TIMEOUT_MS)),
    ]);
    return answers.map((answer) => ({ address: answer.address, family: answer.family === 6 ? (6 as const) : (4 as const) }));
  };
  // SSH reaches public addresses only: the plane sits on Fly's private network.
  const sshClient = createSshClient({ resolveHost, isPublic: isPublicIp });
  const sshExecutor = createSshCommandExecutor({
    store,
    provisioner,
    accounts: createAgentAccountRepository({ db }),
    grantGate: createGrantGate({ replayStore: createReplayStoreRepository({ db }) }),
    audited: createAuditedExecutor({ auditRepository: createAgentAccountAuditRepository({ appendPath: createSecurityAuditRepository({ db }) }), hash: sha3 }),
    ssh: sshClient,
    planeScope: (ref) => metadata.read(ref).then((facts) => facts?.scope ?? null),
    usage,
    issuerPublicKey: config.authorityPublicKey,
    presenterKeyId: config.presenterKeyId,
    verify: verifyEd25519,
    hash: sha3,
    sha256,
    now: () => Date.now(),
    rotationGraceMs: 300_000,
  });
  // A person's own model key (ADR 0009): streamed model calls to openrouter.ai, public addresses only.
  const inferenceExecutor = createInferenceExecutor({
    store,
    provisioner,
    accounts: createAgentAccountRepository({ db }),
    grantGate: createGrantGate({ replayStore: createReplayStoreRepository({ db }) }),
    audited: createAuditedExecutor({ auditRepository: createAgentAccountAuditRepository({ appendPath: createSecurityAuditRepository({ db }) }), hash: sha3 }),
    network: createPinnedHttpsStreamClient({ resolveHost, isPublic: isPublicIp }),
    planeScope: (ref) => metadata.read(ref).then((facts) => facts?.scope ?? null),
    usage,
    issuerPublicKey: config.authorityPublicKey,
    presenterKeyId: config.presenterKeyId,
    verify: verifyEd25519,
    hash: sha3,
    sha256,
    now: () => Date.now(),
    rotationGraceMs: 300_000,
  });
  // Website logins: the plane seals the login to the browser worker's one-time key; it never types it.
  const browserFill = createBrowserFillExecutor({
    store,
    provisioner,
    accounts: createAgentAccountRepository({ db }),
    grantGate: createGrantGate({ replayStore: createReplayStoreRepository({ db }) }),
    audited: createAuditedExecutor({ auditRepository: createAgentAccountAuditRepository({ appendPath: createSecurityAuditRepository({ db }) }), hash: sha3 }),
    issuerPublicKey: config.authorityPublicKey,
    presenterKeyId: config.presenterKeyId,
    verify: verifyEd25519,
    hash: sha3,
    sha256,
    totpHmac,
    now: () => Date.now(),
    rotationGraceMs: 300_000,
  });
  // Model-key cleanup refs (ADR 0009): a fenced first write is admitted against them, and the sweep below settles them.
  const cleanupRefs = createModelKeyCleanupRepository({ db });
  // Saved sign-ins: ingest a capture sealed to the plane's capture key, and restore one under a grant.
  const browserSessions = createBrowserSessionExecutor({
    store,
    provisioner,
    accounts: createAgentAccountRepository({ db }),
    grantGate: createGrantGate({ replayStore: createReplayStoreRepository({ db }) }),
    audited: createAuditedExecutor({ auditRepository: createAgentAccountAuditRepository({ appendPath: createSecurityAuditRepository({ db }) }), hash: sha3 }),
    planeScope: (ref) => metadata.read(ref).then((facts) => facts?.scope ?? null),
    usage,
    captureKey: deriveCaptureKey(config.writeDigestKey),
    issuerPublicKey: config.authorityPublicKey,
    presenterKeyId: config.presenterKeyId,
    verify: verifyEd25519,
    hash: sha3,
    sha256,
    now: () => Date.now(),
    rotationGraceMs: 300_000,
  });
  const server = createServer(
    createPlaneRequestHandler({
      secret: config.serviceSecret,
      modelKeyCleanup: cleanupRefs,
      store,
      usage,
      oauth: { endpoints: OAUTH_PROVIDER_ENDPOINTS, clientFor: (providerSlug) => config.oauthClients[providerSlug] ?? null, network },
      provisioner,
      executor,
      ssh: { client: sshClient, executor: sshExecutor },
      inference: inferenceExecutor,
      browser: { executor: browserFill, sessions: browserSessions },
      hmac: (key, text) => createHmac('sha256', key).update(text).digest('hex'),
      sha256,
      now: () => Date.now(),
    }),
  );
  await new Promise<void>((resolve) => server.listen(config.port, resolve));
  // Erasure reaches the vault: refs whose reference row cascaded away are deleted (review MED-1).
  const accounts = createAgentAccountRepository({ db });
  // The main DB's advisory locks, as web takes them: the sweep settles a model key's cleanup ref only under its owner's lock.
  const lockModelKey = createAccountChangeLock(getAdvisoryLockPool());
  const sweep = setInterval(() => {
    void sweepOrphanedRefs({ metadata, accounts, provisioner, store, now: () => Date.now() })
      .then(() => sweepAbandonedModelKeys({ cleanupRefs, accounts, provisioner, store, lockModelKey, now: () => Date.now() }))
      .then((swept) => {
        // Counts only. A ref that keeps failing stays for the next run; this line is what says one is stuck.
        if (swept.failed > 0) process.stderr.write(`credential-plane: ${JSON.stringify({ event: 'model_key_sweep_incomplete', ...swept })}\n`);
      })
      .catch(() => undefined);
  }, ORPHAN_SWEEP_INTERVAL_MS);
  sweep.unref();
  server.on('close', () => {
    clearInterval(sweep);
    void metadataPool.end();
  });
  return server;
}
