import { S3Client } from '@aws-sdk/client-s3';

type Env = Record<string, string | undefined>;

export type UploadSigningKey =
  | { kind: 'dedicated'; accessKeyId: string; secretAccessKey: string }
  /** Sign with the app's own storage key. */
  | { kind: 'shared' }
  | { kind: 'misconfigured'; reason: string };

const SHARING_ENVIRONMENTS: ReadonlySet<string | undefined> = new Set(['development', 'test']);

/**
 * Which storage key signs the upload URLs handed to clients.
 *
 * A signed URL carries the rights of the key that signed it, so uploads get a key
 * of their own that may only write under `uploads/staging/`. Without one the app
 * refuses to sign, unless it runs in development or tests, or
 * UPLOAD_SIGNING_ALLOW_SHARED_KEY=true says that sharing its key is intended.
 */
export function resolveUploadSigningKey(env: Env): UploadSigningKey {
  const accessKeyId = env.UPLOAD_SIGNING_ACCESS_KEY_ID;
  const secretAccessKey = env.UPLOAD_SIGNING_SECRET_ACCESS_KEY;
  if (accessKeyId && secretAccessKey) {
    return accessKeyId === env.AWS_ACCESS_KEY_ID
      ? { kind: 'misconfigured', reason: 'UPLOAD_SIGNING_ACCESS_KEY_ID is the same key as AWS_ACCESS_KEY_ID' }
      : { kind: 'dedicated', accessKeyId, secretAccessKey };
  }
  if (accessKeyId || secretAccessKey) {
    return { kind: 'misconfigured', reason: 'only one of UPLOAD_SIGNING_ACCESS_KEY_ID and UPLOAD_SIGNING_SECRET_ACCESS_KEY is set' };
  }
  if (SHARING_ENVIRONMENTS.has(env.NODE_ENV) || env.UPLOAD_SIGNING_ALLOW_SHARED_KEY === 'true') return { kind: 'shared' };
  return { kind: 'misconfigured', reason: 'UPLOAD_SIGNING_ACCESS_KEY_ID and UPLOAD_SIGNING_SECRET_ACCESS_KEY are not set' };
}

let client: S3Client | null = null;

/** The client that signs upload URLs, and nothing else. Throws rather than sign with the wrong key. */
export function getUploadSigningClient(): S3Client {
  const key = resolveUploadSigningKey(process.env);
  if (key.kind === 'misconfigured') throw new Error(`Uploads are not configured: ${key.reason}`);
  const { accessKeyId, secretAccessKey } = key.kind === 'dedicated'
    ? key
    : { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY };
  client ??= new S3Client({
    region: process.env.AWS_REGION ?? 'auto',
    endpoint: process.env.AWS_ENDPOINT_URL_S3,
    credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
    // By default the SDK signs a checksum of the body it was given into the URL; here that is no body at all.
    requestChecksumCalculation: 'WHEN_REQUIRED',
  });
  return client;
}
