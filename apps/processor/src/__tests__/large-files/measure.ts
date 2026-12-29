/**
 * Puts large files through a real processor container and reports what each one
 * cost: peak memory, time, and how long /health took to answer meanwhile.
 *
 * This is where the numbers in services/extraction-limits.ts come from. It is
 * run by .github/workflows/processor-large-files.yml against throwaway services,
 * with the container limited to the memory of the machine it is deployed on.
 * It fails when the kernel had to kill anything or a file ended up in the wrong
 * state, so raising a limit too far shows on the pull request that does it.
 */
import { execFileSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { appendFileSync, readFileSync } from 'fs';
import { Readable } from 'stream';
import { CreateBucketCommand, DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import pg from 'pg';
import PgBoss from 'pg-boss';
import sharp from 'sharp';
import { EXTRACTION_LIMIT_BYTES } from '../../services/extraction-limits';
import { buildDocx } from '../../services/__tests__/build-docx';
import { buildPdf } from '../../services/__tests__/build-pdf';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const CONTAINER = env('PROCESSOR_CONTAINER');
const HEALTH_URL = env('PROCESSOR_HEALTH_URL');
const BUCKET = env('BUCKET_NAME');
const DATABASE_URL = env('DATABASE_URL');
// It writes rows and objects, so nothing but a local, disposable service will do.
for (const url of [DATABASE_URL, env('AWS_ENDPOINT_URL_S3')]) {
  if (!/^(localhost|127\.0\.0\.1)$/.test(new URL(url).hostname)) throw new Error('Only runs against local services');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const s3 = new S3Client({
  region: 'us-east-1',
  endpoint: env('AWS_ENDPOINT_URL_S3'),
  forcePathStyle: true,
  credentials: { accessKeyId: env('AWS_ACCESS_KEY_ID'), secretAccessKey: env('AWS_SECRET_ACCESS_KEY') },
});
const db = new pg.Client({ connectionString: DATABASE_URL });
const boss = new PgBoss({ connectionString: DATABASE_URL, schema: 'pgboss', supervise: false, schedule: false });

type Chunks = () => Iterable<Buffer>;
interface LargeFile {
  name: string;
  mimeType: string;
  /** Built when its turn comes, so only one is in memory. */
  make: () => Promise<Chunks>;
  expected: 'completed' | 'visual';
  /** What has to be recorded besides the status. */
  note?: RegExp;
}

const whole = (bytes: Buffer): Chunks => () => [bytes];

/** `size` bytes around a start and an end, never held at once. */
function padded(start: Buffer, size: number, end: Buffer = Buffer.alloc(0)): Chunks {
  const block = randomBytes(8 * MIB);
  return function* () {
    yield start;
    for (let left = size - start.length - end.length; left > 0; left -= block.length) {
      yield block.subarray(0, Math.min(left, block.length));
    }
    yield end;
  };
}

const LINE = 'The quick brown fox jumps over the lazy dog, and then it does so again. ';
const lines = (bytes: number, line: (i: number) => string): string => {
  const out: string[] = [];
  for (let length = 0, i = 0; length < bytes; i++) {
    const next = line(i);
    out.push(next);
    length += next.length + 1;
  }
  return out.join('\n');
};

const noiseImage = (side: number) =>
  sharp(randomBytes(side * side * 3), { raw: { width: side, height: side, channels: 3 }, limitInputPixels: false });

/** A scan: every page is one large photo, and there is no text. */
async function scannedPdf(size: number): Promise<Buffer> {
  const side = 4000;
  const photo = await noiseImage(side).jpeg({ quality: 75 }).toBuffer();
  const pages = Math.max(1, Math.floor((size - MIB) / photo.length));
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')];
  const offsets: number[] = [];
  let at = parts[0].length;
  const object = (...body: Buffer[]) => {
    offsets.push(at);
    const all = [Buffer.from(`${offsets.length} 0 obj`), ...body, Buffer.from('endobj\n')];
    parts.push(...all);
    at += all.reduce((sum, part) => sum + part.length, 0);
  };
  const text = (value: string) => Buffer.from(value);
  object(text('<</Type/Catalog/Pages 2 0 R>>'));
  object(text(`<</Type/Pages/Kids[${Array.from({ length: pages }, (_, i) => `${3 + i * 3} 0 R`).join(' ')}]/Count ${pages}>>`));
  for (let i = 0; i < pages; i++) {
    const first = 3 + i * 3;
    const draw = 'q 612 0 0 792 0 0 cm /I Do Q';
    object(text(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</XObject<</I ${first + 2} 0 R>>>>/Contents ${first + 1} 0 R>>`));
    object(text(`<</Length ${draw.length}>>stream\n${draw}\nendstream`));
    object(
      text(`<</Type/XObject/Subtype/Image/Width ${side}/Height ${side}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${photo.length}>>stream\n`),
      photo,
      text('\nendstream'),
    );
  }
  parts.push(
    text(
      `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}` +
        `trailer<</Size ${offsets.length + 1}/Root 1 0 R>>\nstartxref\n${at}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(parts);
}

const textPdf = (size: number) =>
  buildPdf(
    Array.from({ length: Math.floor((size * 0.9) / 4500) }, (_, page) =>
      `BT /F1 9 Tf 40 750 Td 11 TL ${Array.from({ length: 50 }, (_, i) => `(${page}.${i} ${LINE}) Tj T*`).join(' ')} ET`,
    ),
  );

/** A real video whose index sits behind `size` bytes nobody needs, as a camera writes it. */
function video(size: number): Chunks {
  const inContainer = (...command: string[]) => execFileSync('docker', ['exec', CONTAINER, ...command], { maxBuffer: 200 * MIB });
  inContainer('ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=3840x2160:rate=30:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-f', 'mp4', '-y', '/tmp/v.mp4');
  const mp4 = inContainer('cat', '/tmp/v.mp4');
  const moov = mp4.lastIndexOf('moov') - 4;
  const free = Buffer.alloc(16);
  free.writeUInt32BE(1, 0);
  free.write('free', 4);
  free.writeBigUInt64BE(BigInt(size - mp4.length), 8);
  return padded(Buffer.concat([mp4.subarray(0, moov), free]), size, mp4.subarray(moov));
}

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const LIMITS = EXTRACTION_LIMIT_BYTES;
const FILES: LargeFile[] = [
  { name: 'PNG at the limit', mimeType: 'image/png', expected: 'visual', make: async () => whole(await noiseImage(Math.floor(Math.sqrt((LIMITS.image * 0.98) / 3))).png({ compressionLevel: 0 }).toBuffer()) },
  { name: 'JPEG of 256 megapixels', mimeType: 'image/jpeg', expected: 'visual', make: async () => whole(await noiseImage(16_000).jpeg({ quality: 10 }).toBuffer()) },
  { name: 'scanned PDF at the limit', mimeType: 'application/pdf', expected: 'visual', make: async () => whole(await scannedPdf(LIMITS.pdf)) },
  { name: 'PDF of nothing but text at the limit', mimeType: 'application/pdf', expected: 'visual', note: /too_large/, make: async () => whole(textPdf(LIMITS.pdf)) },
  { name: 'Word document of nothing but text at the limit', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', expected: 'visual', note: /too_large/, make: async () => whole(buildDocx(lines(LIMITS.word * 0.7, (i) => `${i} ${LINE}`).split('\n'))) },
  { name: 'text at the limit', mimeType: 'text/plain', expected: 'completed', make: async () => whole(Buffer.from(lines(LIMITS.text - MIB, (i) => `${i} ${LINE}`))) },
  { name: '10 MB PDF of nothing but text', mimeType: 'application/pdf', expected: 'completed', make: async () => whole(textPdf(10 * MIB)) },
  { name: '5 MB Word document of nothing but text', mimeType: DOCX, expected: 'completed', make: async () => whole(buildDocx(lines(3.5 * MIB, (i) => `${i} ${LINE}`).split('\n'))) },
  { name: 'JSON at the limit', mimeType: 'application/json', expected: 'completed', make: async () => whole(Buffer.from(`[${lines(LIMITS.text - MIB, (i) => `{"id":${i},"name":"Person ${i}","tags":["a","b"],"amount":${i}.5},`).replaceAll('\n', '')}{"id":0}]`)) },
  { name: 'PDF over the limit', mimeType: 'application/pdf', expected: 'visual', note: /too_large/, make: async () => whole(textPdf(LIMITS.pdf * 1.3)) },
  { name: '1 GB video', mimeType: 'video/mp4', expected: 'visual', note: /thumbnail/, make: async () => video(GIB) },
  { name: '10 GB file', mimeType: 'application/octet-stream', expected: 'visual', make: async () => padded(Buffer.from('PageSpace large file'), 10 * GIB) },
];

/** Files just small enough to be worked on beside a document (see document-line), each different. */
const BESIDE: LargeFile[] = [
  { name: 'JSON', mimeType: 'application/json', expected: 'completed', make: async () => whole(Buffer.from(JSON.stringify(Array.from({ length: 100_000 }, (_, id) => ({ id, name: `Person ${id}`, key: randomBytes(16).toString('hex') }))))) },
  { name: 'PNG', mimeType: 'image/png', expected: 'visual', make: async () => whole(await noiseImage(1800).png({ compressionLevel: 0 }).toBuffer()) },
  { name: 'WebP of 36 megapixels', mimeType: 'image/webp', expected: 'visual', make: async () => whole(await noiseImage(6000).webp({ quality: 5, effort: 0 }).toBuffer()) },
];

async function store(chunks: Chunks): Promise<{ hash: string; size: number }> {
  const sha = createHash('sha256');
  let size = 0;
  for (const chunk of chunks()) {
    sha.update(chunk);
    size += chunk.length;
  }
  const hash = sha.digest('hex');
  await new Upload({
    client: s3,
    partSize: 16 * MIB,
    params: { Bucket: BUCKET, Key: `files/${hash}/original`, Body: Readable.from(chunks()) },
  }).done();
  return { hash, size };
}

async function insertPage(hash: string, mimeType: string): Promise<string> {
  const id = `pg_${randomBytes(8).toString('hex')}`;
  await db.query(
    `INSERT INTO pages (id, title, type, content, "driveId", position, "isTrashed", "filePath", "mimeType", "processingStatus", "createdAt", "updatedAt")
     VALUES ($1, 'large file', 'FILE', '', 'drv_large', 1, false, $2, $3, 'pending', NOW(), NOW())`,
    [id, hash, mimeType],
  );
  return id;
}

/** Memory the container cannot give back (not its file cache), and how often the kernel killed something in it. */
function readMemory(cgroup: string): { anon: number; kills: number } {
  const field = (file: string, name: string) =>
    Number(new RegExp(`^${name} (\\d+)`, 'm').exec(readFileSync(`${cgroup}/${file}`, 'utf8'))?.[1] ?? NaN);
  return { anon: field('memory.stat', 'anon'), kills: field('memory.events', 'oom_kill') };
}

async function health(): Promise<number> {
  const started = Date.now();
  const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(60_000) });
  await res.arrayBuffer();
  if (!res.ok) throw new Error(`/health answered ${res.status}`);
  return Date.now() - started;
}

async function restartProcessor(): Promise<string> {
  execFileSync('docker', ['restart', CONTAINER], { stdio: 'ignore' });
  for (let i = 0; i < 120; i++) {
    if (await health().catch(() => null)) break;
    await sleep(500);
  }
  await health();
  const id = execFileSync('docker', ['inspect', '-f', '{{.Id}}', CONTAINER]).toString().trim();
  return `/sys/fs/cgroup/system.slice/docker-${id}.scope`;
}

interface Row { name: string; size: number; status: string; note: string; seconds: number; peak: number; kills: number; slowest: number; ok: boolean }

/** Process the files at the same time and watch the container until each page is settled. */
async function measure(name: string, files: LargeFile[]): Promise<Row> {
  const stored: Array<{ hash: string; size: number; page: string; file: LargeFile }> = [];
  for (const file of files) {
    const object = await store(await file.make());
    stored.push({ ...object, file, page: await insertPage(object.hash, file.mimeType) });
  }
  const cgroup = await restartProcessor();

  let peak = 0;
  let kills = 0;
  let slowest = 0;
  const memory = setInterval(() => {
    const now = readMemory(cgroup);
    peak = Math.max(peak, now.anon);
    kills = Math.max(kills, now.kills);
  }, 50);
  let watching = true;
  const healthChecks = (async () => {
    while (watching) {
      slowest = Math.max(slowest, await health().catch(() => 60_000));
      await sleep(100);
    }
  })();

  const started = Date.now();
  for (const [i, { page, hash, file }] of stored.entries()) {
    const options = { retryLimit: 0, expireInSeconds: 3600 };
    // The two queues that take uploads and reprocessed files run side by side.
    if (i === 0) await boss.send('pull-verify', { pageId: page, contentHash: hash }, options);
    else await boss.send('ingest-file', { fileId: page, contentHash: hash, mimeType: file.mimeType, originalName: 'x' }, options);
  }

  const settled = new Map<string, { status: string; note: string }>();
  while (settled.size < stored.length && Date.now() - started < 12 * 60_000) {
    await sleep(250);
    const { rows } = await db.query(
      `SELECT id, "processingStatus" AS status, "processingError" AS error, COALESCE("extractionMetadata"->>'skippedReason', "extractionMetadata"->>'thumbnailKey') AS skipped, length(content) AS chars
         FROM pages WHERE id = ANY($1) AND "processingStatus" NOT IN ('pending', 'processing')`,
      [stored.map(({ page }) => page)],
    );
    for (const row of rows) {
      settled.set(row.id, { status: row.status, note: row.error ?? row.skipped ?? (row.chars > 0 ? `${row.chars} characters` : '') });
    }
  }
  // Reprocessed images and videos are settled before the work on them is done.
  while (Date.now() - started < 12 * 60_000) {
    const { rows } = await db.query(`SELECT 1 FROM pgboss.job WHERE name IN ('image-optimize', 'video-process') AND state IN ('created', 'retry', 'active') LIMIT 1`);
    if (rows.length === 0) break;
    await sleep(250);
  }
  const seconds = (Date.now() - started) / 1000;
  const unfinished = await db.query(
    `SELECT name, state, output FROM pgboss.job
      WHERE name IN ('image-optimize', 'video-process') AND data->>'fileId' = ANY($1) AND (state <> 'completed' OR output->>'success' = 'false')`,
    [stored.map(({ page }) => page)],
  );
  if (unfinished.rows.length > 0) console.error(`${name}: follow-up jobs did not succeed`, unfinished.rows);
  await sleep(300);
  watching = false;
  clearInterval(memory);
  await healthChecks;
  for (const { hash } of stored) await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: `files/${hash}/original` }));

  const results = stored.map(({ page, file }) => ({ file, ...(settled.get(page) ?? { status: 'never settled', note: '' }) }));
  return {
    name,
    size: stored.reduce((sum, { size }) => sum + size, 0),
    status: [...new Set(results.map(({ status }) => status))].join(', '),
    note: results.length > 4 ? '' : results.map(({ note }) => note.slice(0, 120)).filter(Boolean).join('; '),
    seconds,
    peak,
    kills,
    slowest,
    ok: kills === 0 && unfinished.rows.length === 0 && results.every(({ status, note, file }) => status === file.expected && (file.note ?? /^/).test(note)),
  };
}

async function main(): Promise<void> {
  await db.connect();
  boss.on('error', (error) => console.error('pg-boss:', error.message));
  await boss.start();
  await s3.send(new CreateBucketCommand({ Bucket: BUCKET }));
  await db.query(`INSERT INTO users (id, email, name, "createdAt", "updatedAt") VALUES ('usr_large', 'large@example.test', 'Large', NOW(), NOW())`);
  await db.query(`INSERT INTO drives (id, name, slug, "ownerId", "createdAt", "updatedAt") VALUES ('drv_large', 'Large', 'large', 'usr_large', NOW(), NOW())`);

  const rows: Row[] = [];
  const add = (row: Row) => {
    rows.push(row);
    console.log(JSON.stringify(row));
  };
  for (const file of FILES) add(await measure(file.name, [file]));
  const named = (name: string) => FILES.find((file) => file.name === name)!;
  const pdf = named('PDF of nothing but text at the limit');
  add(await measure('the largest PDF, PNG, JSON and video at once', [pdf, named('PNG at the limit'), named('JSON at the limit'), { ...named('1 GB video'), note: undefined }]));
  // One after another for as long as the PDF takes, so that some are at their peak when it is.
  add(await measure('the largest PDF beside 45 files that need not wait', [pdf, ...Array.from({ length: 15 }, () => BESIDE).flat()]));

  const table = [
    '| File | Size | Peak memory | Killed | Time | Slowest /health | Ended as |',
    '|---|---|---|---|---|---|---|',
    ...rows.map((row) =>
      `| ${row.ok ? '' : '❌ '}${row.name} | ${(row.size / MIB).toFixed(0)} MB | ${(row.peak / MIB).toFixed(0)} MB | ${row.kills} | ${row.seconds.toFixed(1)} s | ${row.slowest} ms | ${row.status}${row.note ? ` (${row.note})` : ''} |`,
    ),
  ].join('\n');
  console.log(`\n${table}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Processor and large files\n\n${table}\n`);
  await boss.stop({ graceful: false });
  await db.end();
  process.exit(rows.every((row) => row.ok) ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
