/**
 * POST /api/internal/env-bridge/pty/kill — signal a local terminal (M2): the
 * pane's close (SIGHUP), the reaper, an explicit kill. Server-to-server (HMAC
 * over the raw body); served by the instance holding the machine's socket.
 * Asking to kill a terminal this instance no longer holds is not an error —
 * it is already gone.
 */
import { localPtyKillRequestSchema } from '@pagespace/lib/agent-workspaces/local-pty-contract';
import { getPtyChannelRegistry } from '@/lib/env-bridge/pty-channels';
import { admitProxyRequest, proxyJson } from '@/lib/env-bridge/pty-proxy';

export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 4 * 1024;

export async function POST(request: Request) {
  const admitted = await admitProxyRequest(request, localPtyKillRequestSchema, MAX_BODY_BYTES);
  if (!admitted.ok) return admitted.response;
  const registry = await getPtyChannelRegistry();
  const known = registry.hasSession(admitted.body.sessionId);
  if (known) registry.kill(admitted.body.sessionId, admitted.body.signal ?? 'SIGHUP');
  return proxyJson(200, { ok: true, known });
}
