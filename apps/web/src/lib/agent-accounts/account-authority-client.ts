/**
 * The web process's handle on the agent-account authority (L2·G2). Wiring
 * only: it reads the variables the web process is allowed to hold — the
 * plane's URL and service secret, the executor's presenter key id, the
 * grant-signing key and (optional) the step-up consent-signing key — and builds
 * `createAccountAuthority` once. Without the consent key, permissions can be
 * narrowed but never widened.
 *
 * It holds NO store identity and cannot reach material: the plane client has
 * no read route (ADR 0005 §3.4). When any variable is absent the feature is
 * simply off (`null`): routes answer 503 and the `http_request` tool is not
 * offered. A malformed signing key is also "off", never a fallback key.
 */
import { createHash } from 'node:crypto';
import { createAccountAuthority, type AccountAuthority } from '@pagespace/lib/agent-accounts/account-authority-executor';
import { createAgentAccountRepository } from '@pagespace/lib/agent-accounts/agent-account-repository';
import { createAccountFactsRepository } from '@pagespace/lib/agent-accounts/account-facts-repository';
import { createPlaneClient, PLANE_SERVICE_SECRET_VAR, PLANE_URL_VAR } from '@pagespace/lib/agent-accounts/plane-client';
import { isAgentAccountsConfigured, PRESENTER_KEY_ID_ENV } from './agent-accounts-config';
import { loadAccountAuthorityKeyring, loadAccountConsentSigningKey } from '@pagespace/lib/auth/account-authority-signing-key';
import type { PresenterKeyId } from '@pagespace/lib/agent-accounts/grant';
import { AGENT_ACCOUNT_OPERATIONS } from '@pagespace/lib/agent-accounts/registry/google-operations';
import { db, getAdvisoryLockPool } from '@pagespace/db/db';
import { createAccountChangeLock } from '@pagespace/lib/agent-accounts/account-change-lock';
import { createModelKeyCleanupRepository } from '@pagespace/lib/agent-accounts/model-key-cleanup-repository';
import { endLiveSignIns } from './live-browser-sign-out';
import { loggers } from '@pagespace/lib/logging/logger-config';

let cached: AccountAuthority | null | undefined;

export function getAccountAuthority(): AccountAuthority | null {
  if (cached !== undefined) return cached;
  if (!isAgentAccountsConfigured()) {
    cached = null;
    return cached;
  }
  try {
    const keyring = loadAccountAuthorityKeyring(process.env);
    cached = createAccountAuthority({
      accounts: createAgentAccountRepository({ db }),
      facts: createAccountFactsRepository(),
      plane: createPlaneClient({ baseUrl: process.env[PLANE_URL_VAR]!.trim(), secret: process.env[PLANE_SERVICE_SECRET_VAR]!.trim() }),
      authorityKey: keyring.current,
      presenterKeyId: process.env[PRESENTER_KEY_ID_ENV]!.trim() as PresenterKeyId,
      // The SAME registry the plane loads: both canonicalize every request with it, or no digest matches.
      registry: AGENT_ACCOUNT_OPERATIONS,
      consentKey: loadAccountConsentSigningKey(process.env),
      lockAccount: createAccountChangeLock(getAdvisoryLockPool()),
      modelKeyCleanup: createModelKeyCleanupRepository({ db }),
      // Which step of a model-key save or removal failed, with the plane's reason code; never the key.
      // The plane or its store failing is an outage (error); a person's own mistake or a busy lock is not (warn).
      reportModelKeyFailure: (report) =>
        report.reason === 'plane_unavailable' || report.reason === 'store_refused'
          ? loggers.api.error('Model key change failed', { ...report })
          : loggers.api.warn('Model key change refused', { ...report }),
      // A sign-out, revoke or edit ends the browsers this process runs that are still signed in with the login.
      endLiveSignIns,
      hash: (bytes) => createHash('sha3-256').update(bytes).digest('hex'),
      now: () => Date.now(),
    });
  } catch {
    cached = null;
  }
  return cached;
}
