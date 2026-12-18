/**
 * `decideRelayRequest` — one request a script sent through the account relay
 * (ADR 0012 T2, T9, T11). Pure.
 *
 * The body is hostile bytes. It must parse to exactly the `http_request`
 * tool's input shape (same fields, same limits), name an account the `bash`
 * call declared, and fit the run's request budget. Only then does the caller
 * hand it to the account authority, which authorizes it exactly as it would
 * the model's own `http_request` call. This function narrows; it never grants.
 */
import { z } from 'zod';

export const RELAY_MAX_REQUESTS_PER_RUN = 300;
/** The same limit the `http_request` tool puts on a body. */
export const RELAY_MAX_BODY_CHARS = 1_000_000;

const relayRequestSchema = z
  .object({
    accountId: z.string().min(1).max(64),
    method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
    url: z.string().min(1).max(4_096),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().max(RELAY_MAX_BODY_CHARS).optional(),
  })
  .strict();

export type RelayRequest = {
  readonly accountId: string;
  readonly method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
};

export type RelayRequestRefusal = 'relay_bad_request' | 'relay_account_not_declared' | 'relay_limit_reached';

export type RelayRequestVerdict =
  | { readonly ok: true; readonly request: RelayRequest }
  | { readonly ok: false; readonly accountId: string | null; readonly reason: RelayRequestRefusal };

export function decideRelayRequest({
  body,
  declaredAccountIds,
  requestsSoFar,
}: {
  readonly body: string;
  readonly declaredAccountIds: readonly string[];
  readonly requestsSoFar: number;
}): RelayRequestVerdict {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { ok: false, accountId: null, reason: 'relay_bad_request' };
  }
  const parsed = relayRequestSchema.safeParse(value);
  if (!parsed.success) return { ok: false, accountId: null, reason: 'relay_bad_request' };
  const { accountId, method, url, headers, body: requestBody } = parsed.data;
  if (!declaredAccountIds.includes(accountId)) return { ok: false, accountId, reason: 'relay_account_not_declared' };
  if (requestsSoFar >= RELAY_MAX_REQUESTS_PER_RUN) return { ok: false, accountId, reason: 'relay_limit_reached' };
  return { ok: true, request: { accountId, method, url, headers: headers ?? {}, body: requestBody ?? '' } };
}
