import { afterEach, describe, expect, it, vi } from 'vitest';
import { signPart } from '../multipart-storage';
import { issuePresignedPutUrl } from '../s3-effects';
import { resolveUploadSigningKey } from '../upload-signing';

const KEY = { UPLOAD_SIGNING_ACCESS_KEY_ID: 'signer', UPLOAD_SIGNING_SECRET_ACCESS_KEY: 'signer-secret' };

describe('resolveUploadSigningKey', () => {
  it.each(['production', 'development'])('uses the upload key when it is set (%s)', (NODE_ENV) => {
    expect(resolveUploadSigningKey({ NODE_ENV, ...KEY, UPLOAD_SIGNING_ALLOW_SHARED_KEY: 'true' }))
      .toEqual({ kind: 'dedicated', accessKeyId: 'signer', secretAccessKey: 'signer-secret' });
  });

  it('refuses in production when no upload key is set', () => {
    expect(resolveUploadSigningKey({ NODE_ENV: 'production', AWS_ACCESS_KEY_ID: 'main' }).kind).toBe('misconfigured');
    expect(resolveUploadSigningKey({ NODE_ENV: 'production', UPLOAD_SIGNING_ALLOW_SHARED_KEY: '1' }).kind).toBe('misconfigured');
  });

  it('shares the app key in production only when told to, and in development and tests', () => {
    expect(resolveUploadSigningKey({ NODE_ENV: 'production', UPLOAD_SIGNING_ALLOW_SHARED_KEY: 'true' })).toEqual({ kind: 'shared' });
    expect(resolveUploadSigningKey({ NODE_ENV: 'development' })).toEqual({ kind: 'shared' });
    expect(resolveUploadSigningKey({ NODE_ENV: 'test' })).toEqual({ kind: 'shared' });
  });

  it.each([undefined, '', 'staging'])('treats an environment it does not know (%s) like production', (NODE_ENV) => {
    expect(resolveUploadSigningKey({ NODE_ENV }).kind).toBe('misconfigured');
  });

  it.each([
    ['only the ID', { UPLOAD_SIGNING_ACCESS_KEY_ID: 'signer' }],
    ['only the secret', { UPLOAD_SIGNING_SECRET_ACCESS_KEY: 'signer-secret' }],
    ["the app's own key", { ...KEY, AWS_ACCESS_KEY_ID: 'signer' }],
  ])('refuses %s, whatever else is set', (_label, env) => {
    expect(resolveUploadSigningKey({ NODE_ENV: 'development', UPLOAD_SIGNING_ALLOW_SHARED_KEY: 'true', ...env }).kind).toBe('misconfigured');
  });
});

describe.each([
  ['issuePresignedPutUrl', () => issuePresignedPutUrl('uploads/staging/job-1', 'image/png', 10, 900)],
  ['signPart', () => signPart({ key: 'uploads/staging/job-1', storageUploadId: 'upload-1', partNumber: 1, size: 10, ttlSeconds: 900 })],
])('%s', (_name, sign) => {
  afterEach(() => vi.unstubAllEnvs());
  const storage = () => {
    vi.stubEnv('AWS_ENDPOINT_URL_S3', 'https://storage.example');
    vi.stubEnv('AWS_REGION', 'auto');
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'main');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'main-secret');
    vi.stubEnv('NODE_ENV', 'production');
  };

  it('signs with the upload key, never the app key', async () => {
    storage();
    for (const [name, value] of Object.entries(KEY)) vi.stubEnv(name, value);
    const url = new URL(await sign());
    expect(url.searchParams.get('X-Amz-Credential')).toMatch(/^signer\//);
    expect([...url.searchParams.keys()].filter((name) => /checksum/i.test(name))).toEqual([]);
  });

  it('signs nothing in production without one', async () => {
    storage();
    for (const name of Object.keys(KEY)) vi.stubEnv(name, '');
    await expect((async () => sign())()).rejects.toThrow('Uploads are not configured');
  });
});
