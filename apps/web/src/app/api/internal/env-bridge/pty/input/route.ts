/**
 * POST /api/internal/env-bridge/pty/input — keystrokes for a local terminal
 * (M2). Server-to-server (HMAC over the raw body); the terminal must be live
 * on THIS instance (it is replayed to the holder otherwise). Realtime decided
 * who may type into the pane; this sends what it was given, sealed under the
 * terminal's channel key, split to the bridge's frame cap.
 */
import { localPtyInputRequestSchema } from '@pagespace/lib/agent-workspaces/local-pty-contract';
import { getPtyChannelRegistry } from '@/lib/env-bridge/pty-channels';
import { admitProxyRequest, proxyJson } from '@/lib/env-bridge/pty-proxy';

export const dynamic = 'force-dynamic';

/** A paste, base64 — generous, but bounded. */
const MAX_BODY_BYTES = 512 * 1024;

export async function POST(request: Request) {
  const admitted = await admitProxyRequest(request, localPtyInputRequestSchema, MAX_BODY_BYTES);
  if (!admitted.ok) return admitted.response;
  const registry = await getPtyChannelRegistry();
  const sent = registry.write(admitted.body.sessionId, Buffer.from(admitted.body.dataB64, 'base64'));
  return sent ? proxyJson(200, { ok: true }) : proxyJson(404, { ok: false, reason: 'unknown_session' });
}
