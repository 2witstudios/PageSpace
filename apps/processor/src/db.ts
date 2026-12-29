// Minimal pg Pool interface, narrower than @types/pg's full surface
export interface PgPoolClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  release(): void;
}

interface PgPool {
  on(event: 'error', listener: (error: unknown) => void): unknown;
  connect(): Promise<PgPoolClient>;
  end(): Promise<void>;
}

import pg from 'pg';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { buildAdminPgTypes, type PgTypesConfig } from './admin-pg-types';
import { databaseErrorLabel } from './utils/error-label';
import { toStorableText } from './utils/storable-text';
import { decideExtractionWrite, EXTRACTABLE_PAGE_TYPE } from './extraction-write-guard';
const { Pool } = pg as unknown as {
  Pool: new (config: { connectionString: string; max: number; types?: PgTypesConfig }) => PgPool;
};

let pool: PgPool | null = null;

/**
 * A pool reports a lost idle connection as an `error` event, and one nobody
 * listens for ends the process. The pool has already dropped the connection and
 * opens another when next asked, so there is nothing to do but say so (#3561).
 */
function surviveLostConnections(target: PgPool, name: string): PgPool {
  target.on('error', (error) => {
    loggers.processor.warn(`${name} database pool lost an idle connection: ${databaseErrorLabel(error)}`);
  });
  return target;
}

function getPool(): PgPool {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error('DATABASE_URL is not configured');
    }
    pool = surviveLostConnections(new Pool({ connectionString, max: 5 }), 'main');
  }
  return pool;
}

export function getPoolForWorker(): PgPool {
  return getPool();
}

// Admin PG (trust plane) pool — separate server, separate identity: the
// processor connects as admin_processor_user (admin_chainer + admin_siem)
// via its service-scoped ADMIN_DATABASE_URL (#890 Phase 2). Small max: the
// only consumer is the single-writer audit chainer.
// timestamp-without-tz columns parse as UTC (buildAdminPgTypes): raw-pg
// reads on this pool feed hash recomputation, which must match drizzle's
// UTC wall-clock storage regardless of process TZ.
let adminPool: PgPool | null = null;

export function getAdminPoolForWorker(): PgPool {
  if (!adminPool) {
    const connectionString = process.env.ADMIN_DATABASE_URL;
    if (!connectionString) {
      throw new Error('ADMIN_DATABASE_URL is not configured');
    }
    adminPool = surviveLostConnections(new Pool({ connectionString, max: 2, types: buildAdminPgTypes() }), 'admin');
  }
  return adminPool;
}

export async function setPageProcessing(pageId: string): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query(
      'UPDATE pages SET "processingStatus" = $1 WHERE id = $2',
      ['processing', pageId]
    );
  } finally {
    client.release();
  }
}

type ExtractionMethod = 'text' | 'ocr' | 'visual' | 'hybrid' | 'none';

/**
 * Record a finished extraction.
 *
 * One statement, so the type test and the write cannot disagree: the UPDATE
 * takes the row lock itself and evaluates `type` against the same row version
 * it writes. A page converted to a DOCUMENT between enqueue and here keeps its
 * authored body — the CASE leaves `content` untouched — while the processing
 * bookkeeping still lands, so it does not sit "processing" forever and get
 * marked failed by the stuck-page reconciler.
 */
async function writeExtraction(
  pageId: string,
  content: string,
  metadata: Record<string, unknown> | null,
  status: 'completed' | 'visual',
  extractionMethod: ExtractionMethod,
): Promise<void> {
  const client = await getPool().connect();
  try {
    const result = await client.query(
      `UPDATE pages
          SET content = CASE WHEN type = $1 THEN $2 ELSE content END,
              "processingStatus" = $3,
              "extractionMethod" = $4,
              "extractionMetadata" = $5::jsonb,
              "processedAt" = NOW()
        WHERE id = $6
      RETURNING type`,
      [
        EXTRACTABLE_PAGE_TYPE,
        content,
        status,
        extractionMethod,
        metadata ? JSON.stringify(metadata) : null,
        pageId,
      ]
    );

    const decision = decideExtractionWrite({
      pageType: result.rows.length ? String(result.rows[0].type) : null,
    });

    if (decision.action === 'skip-all') {
      loggers.processor.warn(
        `extraction write skipped: page ${pageId} no longer exists`
      );
    } else if (decision.action === 'skip-content') {
      loggers.processor.warn(
        `extraction content write refused: page ${pageId} is a ${decision.pageType}, not a ${EXTRACTABLE_PAGE_TYPE} — recorded extraction status only`
      );
    }
  } finally {
    client.release();
  }
}

/** Record a finished text extraction. */
export async function setPageCompleted(
  pageId: string,
  content: string,
  metadata: Record<string, unknown> | null,
  extractionMethod: ExtractionMethod = 'text'
): Promise<void> {
  return writeExtraction(pageId, content, metadata, 'completed', extractionMethod);
}

/**
 * Mark a page visual while keeping the text it did yield (a scanned PDF's page
 * numbers or stamps) and its extraction metadata (page count, rendered pages).
 * The same FILE-fenced statement as setPageCompleted.
 */
export async function setPageVisualWithContent(
  pageId: string,
  content: string,
  metadata: Record<string, unknown> | null,
): Promise<void> {
  return writeExtraction(pageId, content, metadata, 'visual', 'visual');
}

/** Mark a page visual. A "too large" note from an earlier attempt no longer holds. */
export async function setPageVisual(pageId: string): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query(
      `UPDATE pages
          SET "processingStatus" = $1,
              "extractionMethod" = $2,
              "extractionMetadata" = CASE WHEN "extractionMetadata" ? 'skippedReason' THEN NULL ELSE "extractionMetadata" END,
              "processedAt" = NOW()
        WHERE id = $3`,
      ['visual', 'visual', pageId]
    );
  } finally {
    client.release();
  }
}

/**
 * Settle a page whose file is over the processor's size limit for reading its
 * kind of file, or took more memory than one file may have. It is not a failure: the file is stored, opens and downloads.
 * Whatever text the page already had stays.
 */
export async function setPageTooLargeToExtract(
  pageId: string,
  overLimit: { sizeBytes?: number; limitBytes?: number } = {},
): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query(
      `UPDATE pages
          SET "processingStatus" = 'visual',
              "extractionMethod" = 'none',
              "extractionMetadata" = $1::jsonb,
              "processingError" = NULL,
              "processedAt" = NOW()
        WHERE id = $2`,
      [JSON.stringify({ skippedReason: 'too_large', sizeBytes: overLimit.sizeBytes, limitBytes: overLimit.limitBytes }), pageId],
    );
  } finally {
    client.release();
  }
}

export interface VideoMetadataRecord {
  duration?: number;
  width?: number;
  height?: number;
  thumbnailKey?: string;
}

/**
 * Add the metadata a `video-process` job found. It leaves `processingStatus`
 * alone: ingest-file already settled the page, and a late job must not
 * overwrite the status of a newer attempt. What it did not find stays as it
 * was: the thumbnail of an earlier attempt is still stored.
 */
export async function setPageVideoProcessed(pageId: string, meta: VideoMetadataRecord): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query(
      'UPDATE pages SET "extractionMetadata" = COALESCE("extractionMetadata", \'{}\'::jsonb) || $1::jsonb, "processedAt" = NOW() WHERE id = $2',
      [JSON.stringify(meta), pageId],
    );
  } finally {
    client.release();
  }
}

/**
 * Finish an uploaded video: its metadata and its final status, in one
 * statement. The upload pipeline writes nothing after this. It used to call
 * setPageVideoProcessed, so every uploaded video stayed 'processing' until the
 * stuck-page reconciler marked it failed (#3552).
 */
export async function setPageVisualVideo(pageId: string, meta: VideoMetadataRecord): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query(
      'UPDATE pages SET "processingStatus" = $1, "extractionMethod" = $2, "extractionMetadata" = $3::jsonb, "processedAt" = NOW() WHERE id = $4',
      ['visual', 'visual', JSON.stringify(meta), pageId],
    );
  } finally {
    client.release();
  }
}

export async function setPageFailed(pageId: string, errorMessage: string): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query(
      'UPDATE pages SET "processingStatus" = $1, "processingError" = $2, "processedAt" = NOW() WHERE id = $3',
      ['failed', toStorableText(errorMessage), pageId]
    );
  } finally {
    client.release();
  }
}

export async function getPageForIngestion(pageId: string): Promise<{
  id: string;
  contentHash: string;
  mimeType: string | null;
  originalFileName: string | null;
} | null> {
  const client = await getPool().connect();
  try {
    const result = await client.query(
      'SELECT id, "filePath" as "contentHash", "mimeType", "originalFileName" FROM pages WHERE id = $1 LIMIT 1',
      [pageId]
    );
    if (!result.rows.length) return null;
    return result.rows[0] as {
      id: string;
      contentHash: string;
      mimeType: string | null;
      originalFileName: string | null;
    };
  } finally {
    client.release();
  }
}
