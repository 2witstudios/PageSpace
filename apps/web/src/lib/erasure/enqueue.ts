import { createUserServiceToken } from '@pagespace/lib/services/validated-service-token';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

/**
 * Enqueue a durable GDPR account-erasure job on the processor (#906).
 *
 * Mints a short-lived `erasure:enqueue` service token against the CALLER's own
 * user resource (the self-service subject, or an admin acting through an
 * admin-gated route) and hands the (requestId, userId) to the processor's
 * pg-boss queue. Returns the jobId for storage on the DSR row.
 */

const PROCESSOR_URL = process.env.PROCESSOR_URL || 'http://processor:3003';

export interface EnqueueErasureParams {
  /** The data_subject_requests row id. */
  requestId: string;
  /** The user whose data is being erased. */
  userId: string;
  /** The authenticated caller minting the token (self or admin). */
  caller: AccessActor;
}

/** The job was not queued, for certain. After any other error there may be one, whose answer got lost. */
export class ErasureNotQueuedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'ErasureNotQueuedError';
  }
}

/** The connection was never made, so the processor did not get the request. */
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

function neverConnected(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof Error && 'code' in cause && typeof cause.code === 'string' && NOT_CONNECTED.has(cause.code);
}

export async function enqueueAccountErasure(params: EnqueueErasureParams): Promise<string> {
  const { token } = await createUserServiceToken(params.caller, ['erasure:enqueue'], '2m').catch((error: unknown) => {
    throw new ErasureNotQueuedError(error);
  });

  const res = await fetch(`${PROCESSOR_URL}/api/erasure/enqueue`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ requestId: params.requestId, userId: params.userId }),
  }).catch((error: unknown) => {
    throw neverConnected(error) ? new ErasureNotQueuedError(error) : error;
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    const error = new Error(`Processor erasure enqueue failed: ${res.status} ${detail}`);
    // Refused before it was queued. A 5xx can come after.
    throw res.status < 500 ? new ErasureNotQueuedError(error) : error;
  }

  const json = (await res.json()) as { jobId?: string };
  if (!json.jobId) {
    throw new Error('Processor erasure enqueue returned no jobId');
  }
  return json.jobId;
}
