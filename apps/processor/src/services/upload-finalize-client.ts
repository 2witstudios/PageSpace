/**
 * Asks the web app to turn a checked upload into its page or attachment
 * (`POST /api/internal/uploads/finalize`), with the same address and secret as
 * the avatar gate. Permissions, quota, billing and audit live there, so both
 * upload paths have the same ones.
 */

const FINALIZE_PATH = '/api/internal/uploads/finalize';
const TIMEOUT_MS = 60_000;

export type FinalizeAnswer = { outcome: 'done'; pageId: string | null } | { outcome: 'refused' } | { outcome: 'gone' };

function isAnswer(body: unknown): body is FinalizeAnswer {
  const outcome = (body as { outcome?: unknown } | null)?.outcome;
  return outcome === 'done' || outcome === 'refused' || outcome === 'gone';
}

/**
 * Throws whenever there is no definite answer, so the job tries again.
 * `published: false` reports bytes that were kept back because they are blocked.
 */
export async function requestFinalize(input: { uploadId: string; userId: string; published: boolean }): Promise<FinalizeAnswer> {
  const webUrl = process.env.WEB_APP_INTERNAL_URL;
  const secret = process.env.SERVICE_API_SECRET;
  if (!webUrl || !secret) {
    throw new Error('Large uploads cannot finish: WEB_APP_INTERNAL_URL or SERVICE_API_SECRET is not set on the processor');
  }
  const response = await fetch(new URL(FINALIZE_PATH, webUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-service-secret': secret, 'x-service-user-id': input.userId },
    body: JSON.stringify({ uploadId: input.uploadId, published: input.published }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`The web app could not finalize the upload (status ${response.status})`);
  const body: unknown = await response.json().catch(() => null);
  if (!isAnswer(body)) throw new Error('The web app gave no usable answer about the upload');
  return body;
}
