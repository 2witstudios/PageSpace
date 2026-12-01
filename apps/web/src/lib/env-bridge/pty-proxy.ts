/**
 * The web half of the local-terminal proxy (M2): what the four internal routes
 * under `/api/internal/env-bridge/pty/*` share. See
 * `@pagespace/lib/agent-workspaces/local-pty-contract` for the wire and
 * `pty-channels.ts` for the terminals themselves.
 *
 * Every request is SERVER-TO-SERVER: realtime proves it is realtime with the
 * HMAC over the raw body (verified BEFORE parsing), and the person the body
 * names is then authorized from scratch — the local-env gate (flag, the
 * code-execution tier, [D-6] owner-only binding, the machine connected) runs
 * here, on the instance that will actually talk to the machine.
 */
import type { z } from 'zod';
import { verifyBroadcastSignature } from '@pagespace/lib/auth/broadcast-auth';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import { resolveHolderRoute, replayToInstance } from './instance-routing';

const json = (status: number, body: Record<string, unknown>) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * Read, size-cap, verify and parse a signed proxy request, then make sure THIS
 * instance is the one holding the env's socket (replaying it there otherwise).
 * @returns the parsed body, or the response that ends the request.
 */
export async function admitProxyRequest<T extends { envId: string }>(request: Request, schema: z.ZodType<T>, maxBytes: number): Promise<{ ok: true; body: T } | { ok: false; response: Response }> {
  if (!isLocalEnvsEnabled()) return { ok: false, response: json(404, { ok: false, error: 'Not found' }) };
  const raw = await request.text();
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) return { ok: false, response: json(413, { ok: false, error: 'Payload too large' }) };
  const signature = request.headers.get('x-broadcast-signature');
  if (!signature || !verifyBroadcastSignature(signature, raw)) return { ok: false, response: json(401, { ok: false, error: 'Authentication failed' }) };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, response: json(400, { ok: false, error: 'Invalid body' }) };
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) return { ok: false, response: json(400, { ok: false, error: 'Invalid body' }) };
  const route = await resolveHolderRoute(parsed.data.envId, request);
  if (route.kind === 'replay') return { ok: false, response: replayToInstance(route.instanceId) };
  if (route.kind === 'not_connected') return { ok: false, response: json(409, { ok: false, reason: 'not_connected' }) };
  return { ok: true, body: parsed.data };
}

export { json as proxyJson };
