import { S3Client, GetObjectCommand, type S3ClientConfig } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

let _client: S3Client | null = null;
let _partSigningClient: S3Client | null = null;

function createClient(options: Partial<S3ClientConfig> = {}): S3Client {
  return new S3Client({
    region: process.env.AWS_REGION ?? 'auto', // 'auto' is the correct value for Tigris; set AWS_REGION for standard AWS S3
    endpoint: process.env.AWS_ENDPOINT_URL_S3,
    credentials: process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
      ? {
          accessKeyId: process.env.AWS_ACCESS_KEY_ID,
          secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
        }
      : undefined,
    ...options,
  });
}

export function getS3Client(): S3Client {
  _client ??= createClient();
  return _client;
}

/**
 * For signing part URLs. By default the SDK signs a checksum of the body it was
 * given into the URL; here that is no body at all, and storage that checks it
 * would refuse every part.
 */
export function getPartSigningClient(): S3Client {
  _partSigningClient ??= createClient({ requestChecksumCalculation: 'WHEN_REQUIRED' });
  return _partSigningClient;
}

export function getS3Bucket(): string {
  return process.env.BUCKET_NAME ?? process.env.TIGRIS_BUCKET ?? process.env.S3_BUCKET ?? 'pagespace-files';
}

export function getPresignedUrlTtl(mimeType: string): number {
  if (mimeType.startsWith('image/') || mimeType.startsWith('video/')) return 3600;
  return 900;
}

/** A download that is paused or cut off goes on with the same URL, so a large one gets time to finish at 1 MB/s. */
export function getDownloadUrlTtl(mimeType: string, bytes: number | null | undefined): number {
  const seconds = Math.ceil((bytes ?? 0) / (1024 * 1024));
  return Math.max(getPresignedUrlTtl(mimeType), Math.min(seconds, 6 * 3600));
}

/** Extract a bare SHA-256 hash from legacy storagePath values like 'files/{hash}/original'. */
export function toContentHash(storagePath: string): string {
  const m = storagePath.match(/^files\/([a-f0-9]{64})\/original$/i);
  return m ? m[1].toLowerCase() : storagePath;
}

export async function generatePresignedUrl(
  contentHash: string,
  preset?: string,
  ttlSeconds = 3600,
  responseContentDisposition?: string,
  responseContentType?: string,
): Promise<string> {
  const key = preset && preset !== 'original'
    ? `cache/${contentHash}/${preset}`
    : `files/${contentHash}/original`;

  const command = new GetObjectCommand({
    Bucket: getS3Bucket(),
    Key: key,
    ...(responseContentDisposition ? { ResponseContentDisposition: responseContentDisposition } : {}),
    ...(responseContentType ? { ResponseContentType: responseContentType } : {}),
  });

  return getSignedUrl(getS3Client(), command, { expiresIn: ttlSeconds });
}
