/**
 * `createInfisicalClient` — every request to Infisical is bounded. A model key's save and the plane's abandoned-key
 * sweep call Infisical while holding the person's model-key lock, so a request that never answers must end as
 * `unavailable` (or `not_sent` for a login), never hang and keep that lock held.
 */
import { describe, expect, it } from 'vitest';
import { createInfisicalClient, type FetchImpl } from '../infisical-client';

/** A fetch that never answers: only an abort ends it, as with a real socket that went silent. */
const silentFetch: FetchImpl = (_input, init) =>
  new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (signal === undefined || signal === null) return;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

/** Logs in, then never answers the secret request. */
const silentAfterLogin: FetchImpl = (input, init) =>
  String(input).endsWith('/universal-auth/login') ? Promise.resolve(Response.json({ accessToken: 't' })) : silentFetch(input, init);

const credentials = { clientId: 'id', clientSecret: 'secret' };
const write = { projectId: 'p', credentials, secretKey: 'acct__api_key', secretValue: 'v', secretComment: '{}' };
const within = <T>(work: Promise<T>) => Promise.race([work, new Promise<'hung'>((done) => setTimeout(() => done('hung'), 1_000))]);

describe('createInfisicalClient timeouts', () => {
  it('given Infisical never answering the login, should end every call without sending anything', async () => {
    const client = createInfisicalClient({ baseUrl: 'https://vault.test', environment: 'prod', timeoutMs: 20 }, silentFetch);
    expect(await Promise.all([within(client.getSecret({ projectId: 'p', credentials, secretKey: 'k' })), within(client.createSecret(write)), within(client.deleteSecret({ projectId: 'p', credentials, secretKey: 'k' }))])).toEqual([
      { ok: false, reason: 'unavailable' },
      { ok: false, reason: 'not_sent' },
      { ok: false, reason: 'unavailable' },
    ]);
  });

  it('given Infisical never answering a request after login, should end it as unavailable (the write may have landed)', async () => {
    const client = createInfisicalClient({ baseUrl: 'https://vault.test', environment: 'prod', timeoutMs: 20 }, silentAfterLogin);
    expect(await Promise.all([within(client.getSecret({ projectId: 'p', credentials, secretKey: 'k' })), within(client.createSecret(write)), within(client.updateSecret(write)), within(client.deleteSecret({ projectId: 'p', credentials, secretKey: 'k' }))])).toEqual([
      { ok: false, reason: 'unavailable' },
      { ok: false, reason: 'unavailable' },
      { ok: false, reason: 'unavailable' },
      { ok: false, reason: 'unavailable' },
    ]);
  });
});
