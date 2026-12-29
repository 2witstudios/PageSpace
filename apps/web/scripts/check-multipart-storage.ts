/**
 * Proves that an object store supports what large uploads rely on. Run it
 * against a throwaway bucket, never the production one:
 *
 *   STORAGE_CHECK_BUCKET=my-test-bucket AWS_ENDPOINT_URL_S3=… AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… \
 *     bun apps/web/scripts/check-multipart-storage.ts [--large]
 *
 * --large also copies an object above 5 GB, the most one CopyObject may copy. It
 * uploads one 16 MB part from this machine and builds the rest inside storage.
 * Everything it writes is under storage-check/ and deleted at the end.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListPartsCommand,
  S3Client,
  UploadPartCommand,
  UploadPartCopyCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { PART_HEADERS } from '@pagespace/lib/services/multipart-upload-core';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const Bucket = process.env.STORAGE_CHECK_BUCKET;
if (!Bucket) throw new Error('STORAGE_CHECK_BUCKET is not set');
if (Bucket === process.env.BUCKET_NAME || /prod/i.test(Bucket)) throw new Error(`Refusing to run against ${Bucket}`);

const s3 = new S3Client({
  region: process.env.AWS_REGION ?? 'auto',
  endpoint: process.env.AWS_ENDPOINT_URL_S3,
  forcePathStyle: process.env.STORAGE_CHECK_PATH_STYLE === '1',
  // As the web app's client: a checksum in the signature would bind the URL to bytes nobody has yet.
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

const prefix = `storage-check/${randomUUID()}`;
const keys = new Set<string>();
const uploads = new Map<string, string>();
const key = (name: string) => {
  const full = `${prefix}/${name}`;
  keys.add(full);
  return full;
};

async function start(Key: string): Promise<string> {
  const { UploadId } = await s3.send(new CreateMultipartUploadCommand({ Bucket, Key, ContentType: 'application/octet-stream' }));
  if (!UploadId) throw new Error('no upload ID');
  uploads.set(UploadId, Key);
  return UploadId;
}

async function finish(Key: string, UploadId: string, etags: string[]): Promise<void> {
  await s3.send(
    new CompleteMultipartUploadCommand({
      Bucket, Key, UploadId,
      MultipartUpload: { Parts: etags.map((ETag, i) => ({ ETag, PartNumber: i + 1 })) },
    }),
  );
  uploads.delete(UploadId);
}

const signPart = (Key: string, UploadId: string, PartNumber: number, ContentLength: number) => {
  const command = new UploadPartCommand({ Bucket, Key, UploadId, PartNumber, ContentLength });
  command.middlewareStack.add(
    (next) => (args) => {
      Object.assign((args.request as { headers: Record<string, string> }).headers, PART_HEADERS);
      return next(args);
    },
    { step: 'build', name: 'partHeaders' },
  );
  const names = new Set(Object.keys(PART_HEADERS));
  return getSignedUrl(s3, command, { expiresIn: 300, signableHeaders: new Set(['host', 'content-length', ...names]), unhoistableHeaders: names });
};

const put = async (url: string, body: Buffer, headers: Record<string, string> = PART_HEADERS) => {
  const res = await fetch(url, { method: 'PUT', body: new Uint8Array(body), headers });
  await res.arrayBuffer();
  return res;
};

let failures = 0;
function check(name: string, ok: boolean, detail: string): void {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} (${detail})`);
}

async function uploading(): Promise<void> {
  const Key = key('object');
  const UploadId = await start(Key);
  const parts = [randomBytes(5 * MIB), randomBytes(5 * MIB), randomBytes(1000)];

  const url = await signPart(Key, UploadId, 1, parts[0].length);
  const short = await put(url, parts[0].subarray(1));
  const long = await put(url, Buffer.concat([parts[0], Buffer.alloc(1)]));
  check('a part of another length than was signed is refused', !short.ok && !long.ok, `shorter ${short.status}, longer ${long.status}`);

  const etags: string[] = [];
  for (const [i, part] of parts.entries()) {
    const res = await put(await signPart(Key, UploadId, i + 1, part.length), part);
    etags.push(res.headers.get('etag') ?? '');
  }
  check('signed parts upload and return an ETag', etags.every(Boolean), `${etags.length} parts`);

  const again = await put(await signPart(Key, UploadId, 2, parts[1].length), parts[1]);
  check('a part can be sent again', again.ok, String(again.status));

  const listed = (await s3.send(new ListPartsCommand({ Bucket, Key, UploadId }))).Parts ?? [];
  check('received parts are listed with their sizes', listed.map((p) => p.Size).join() === parts.map((p) => p.length).join(), listed.map((p) => p.Size).join());

  const lateUrl = await signPart(Key, UploadId, 1, parts[0].length);
  await finish(Key, UploadId, listed.map((p) => p.ETag!));
  const { ContentLength } = await s3.send(new HeadObjectCommand({ Bucket, Key }));
  const stored = Buffer.from(await (await s3.send(new GetObjectCommand({ Bucket, Key }))).Body!.transformToByteArray());
  const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  check('the finished object is the parts in order', ContentLength === stored.length && sha(stored) === sha(Buffer.concat(parts)), `${ContentLength} bytes`);

  const late = await put(lateUrl, randomBytes(parts[0].length));
  const after = Buffer.from(await (await s3.send(new GetObjectCommand({ Bucket, Key }))).Body!.transformToByteArray());
  check('a part URL is dead once the upload is finished', !late.ok && sha(after) === sha(stored), String(late.status));
}

/** See PART_HEADERS. A store that fails this lets anyone who may upload read other people's files. */
async function copyingWithAPartUrl(): Promise<void> {
  const Key = key('filled-by-copy');
  const UploadId = await start(Key);
  const source = `${prefix}/object`;
  const { ContentLength: size } = await s3.send(new HeadObjectCommand({ Bucket, Key: source }));
  const url = await signPart(Key, UploadId, 1, size!);
  const copy = { 'x-amz-copy-source': `${Bucket}/${source}` };
  const attempts: Array<[string, Record<string, string>]> = [
    ['whole', { ...PART_HEADERS, ...copy }],
    ['a few bytes', { ...PART_HEADERS, ...copy, 'x-amz-copy-source-range': 'bytes=0-2' }],
    ['without the signed header', copy],
    ['with another value for it', { ...copy, 'x-amz-copy-source-if-match': '*' }],
  ];
  const statuses: number[] = [];
  for (const [, headers] of attempts) {
    for (const body of [Buffer.alloc(size!), Buffer.alloc(0)]) statuses.push((await put(url, body, headers)).status);
  }
  const { Parts } = await s3.send(new ListPartsCommand({ Bucket, Key, UploadId }));
  check('a part URL cannot be made to copy another object', statuses.every((status) => status >= 400) && !Parts?.length, statuses.join());
}

async function aborting(): Promise<void> {
  const Key = key('aborted');
  const UploadId = await start(Key);
  const part = randomBytes(5 * MIB);
  await put(await signPart(Key, UploadId, 1, part.length), part);
  const listed = await s3.send(new ListMultipartUploadsCommand({ Bucket, Prefix: prefix }));
  // Lets the sweep find what a killed copy above 5 GB left. Uploads don't need it: pending_uploads
  // keeps their IDs. MinIO lists only by exact key, but drops unfinished uploads itself after a day.
  console.log(`info  unfinished uploads listed by prefix: ${(listed.Uploads ?? []).some((u) => u.UploadId === UploadId) ? 'yes' : 'no'}`);

  await s3.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId }));
  uploads.delete(UploadId);
  const late = await put(await signPart(Key, UploadId, 2, part.length), part);
  check('an aborted upload takes no more parts', !late.ok, String(late.status));
  const again = await s3.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId })).then(() => 'accepted', (e: Error) => e.name);
  check('aborting twice is harmless', ['accepted', 'NoSuchUpload'].includes(again), again);
}

/** Copy `source` onto the end of an upload, `count` times or range by range. */
async function copyInto(Key: string, source: string, ranges: Array<string | undefined>, ifMatch?: string): Promise<void> {
  const UploadId = await start(Key);
  const etags: string[] = new Array(ranges.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (next < ranges.length) {
        const i = next++;
        const { CopyPartResult } = await s3.send(
          new UploadPartCopyCommand({
            Bucket, Key, UploadId, PartNumber: i + 1,
            CopySource: `${Bucket}/${source}`, CopySourceRange: ranges[i], CopySourceIfMatch: ifMatch,
          }),
        );
        etags[i] = CopyPartResult!.ETag!;
      }
    }),
  );
  await finish(Key, UploadId, etags);
}

const rangesOf = (size: number, part: number) =>
  Array.from({ length: Math.ceil(size / part) }, (_, i) => `bytes=${i * part}-${Math.min(size, (i + 1) * part) - 1}`);

async function copying(): Promise<void> {
  const source = `${prefix}/object`;
  const { ContentLength: size, ETag } = await s3.send(new HeadObjectCommand({ Bucket, Key: source }));
  const Key = key('copied');
  await copyInto(Key, source, rangesOf(size!, 5 * MIB), ETag);
  const read = async (k: string) => Buffer.from(await (await s3.send(new GetObjectCommand({ Bucket, Key: k }))).Body!.transformToByteArray());
  check('ranges of an object copy into another', (await read(Key)).equals(await read(source)), `${size} bytes`);

  const refused = await copyInto(key('refused'), source, [`bytes=0-${5 * MIB - 1}`], '"0123456789abcdef0123456789abcdef"').then(() => 'copied anyway', (e: Error) => e.name);
  check('a copy is refused when the source changed', refused !== 'copied anyway', refused);
}

async function copyingLarge(): Promise<void> {
  const seed = key('seed');
  const UploadId = await start(seed);
  const part = randomBytes(16 * MIB);
  const res = await put(await signPart(seed, UploadId, 1, part.length), part);
  await finish(seed, UploadId, [res.headers.get('etag')!]);
  const block = key('block');
  await copyInto(block, seed, Array.from({ length: 64 }, () => undefined)); // 1 GB
  const large = key('large');
  await copyInto(large, block, Array.from({ length: 6 }, () => undefined)); // 6 GB

  const single = await s3
    .send(new CopyObjectCommand({ Bucket, Key: key('single'), CopySource: `${Bucket}/${large}` }))
    .then(() => 'allowed', (e: Error) => e.name);
  console.log(`info  one CopyObject of 6 GB: ${single}`);

  const Key = key('large-copy');
  const { ETag } = await s3.send(new HeadObjectCommand({ Bucket, Key: large }));
  const started = Date.now();
  await copyInto(Key, large, rangesOf(6 * GIB, 512 * MIB), ETag);
  const { ContentLength } = await s3.send(new HeadObjectCommand({ Bucket, Key }));
  const tail = await s3.send(new GetObjectCommand({ Bucket, Key, Range: `bytes=${6 * GIB - part.length}-${6 * GIB - 1}` }));
  const same = Buffer.from(await tail.Body!.transformToByteArray()).equals(part);
  check('6 GB copies in ranges', ContentLength === 6 * GIB && same, `${ContentLength} bytes in ${((Date.now() - started) / 1000).toFixed(1)} s`);
}

function leftBehind(what: string, error: Error): void {
  failures += 1;
  console.error(`left behind: ${what} (${error.message})`);
}

try {
  await uploading();
  await copyingWithAPartUrl();
  await aborting();
  await copying();
  if (process.argv.includes('--large')) await copyingLarge();
} finally {
  for (const [UploadId, Key] of uploads) await s3.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId })).catch((e: Error) => e.name === 'NoSuchUpload' || leftBehind(Key, e));
  for (const Key of keys) await s3.send(new DeleteObjectCommand({ Bucket, Key })).catch((e: Error) => leftBehind(Key, e));
}
console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} failed.`);
process.exit(failures === 0 ? 0 : 1);
