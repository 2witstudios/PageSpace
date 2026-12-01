/**
 * POST /api/internal/env-bridge/pty/resize — a local terminal's new size (M2).
 * Server-to-server (HMAC over the raw body); served by the instance holding
 * the machine's socket (replayed there otherwise).
 */
import { localPtyResizeRequestSchema } from '@pagespace/lib/agent-workspaces/local-pty-contract';
import { getPtyChannelRegistry } from '@/lib/env-bridge/pty-channels';
import { admitProxyRequest, proxyJson } from '@/lib/env-bridge/pty-proxy';

export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 4 * 1024;

export async function POST(request: Request) {
  const admitted = await admitProxyRequest(request, localPtyResizeRequestSchema, MAX_BODY_BYTES);
  if (!admitted.ok) return admitted.response;
  const registry = await getPtyChannelRegistry();
  const sent = registry.resize(admitted.body.sessionId, admitted.body.cols, admitted.body.rows);
  return sent ? proxyJson(200, { ok: true }) : proxyJson(404, { ok: false, reason: 'unknown_session' });
}
