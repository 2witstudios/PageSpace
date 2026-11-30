/**
 * POST /api/internal/env-bridge/pty/open — open a terminal on a local
 * environment's machine and stream its whole life back (M2).
 *
 * SERVER-TO-SERVER ONLY: the caller is `apps/realtime`, which owns the pane.
 * The HMAC over the raw body authenticates the realtime SERVICE; the person
 * the body names is then authorized here, from scratch, by the same gate a
 * session spawn and every provision run (`gateLocalEnvBind`: the flag, the
 * code-execution tier, [D-6] owner-only, the machine connected). Only then is
 * a `grant_pty_open` signed — and it goes through the bridge client's full
 * sign path (server policy, Stop, revoke, the audit row first).
 *
 * The response is `text/event-stream`, one JSON `data:` line per event
 * (`localPtyEventSchema`): `pending` while the owner must approve, then
 * `opened`, `data`…, and a final `exit`. Closing the request hangs the
 * terminal up. An instance that does not hold the machine's socket replays
 * the request to the one that does (`admitProxyRequest`).
 */
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { localPtyOpenRequestSchema, type LocalPtyEndReason, type LocalPtyEvent } from '@pagespace/lib/agent-workspaces/local-pty-contract';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { gateLocalEnvBind } from '@/lib/drive-envs/drive-envs-runtime';
import { getPtyChannelRegistry, type PtyChannelListener } from '@/lib/env-bridge/pty-channels';
import { admitProxyRequest, proxyJson } from '@/lib/env-bridge/pty-proxy';

export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 16 * 1024;
const KEEPALIVE_MS = 15_000;

/** A gate refusal, in the pane's vocabulary. */
function endReasonForRefusal(refusal: string): LocalPtyEndReason {
  if (refusal === 'not_connected') return 'not_connected';
  if (refusal === 'revoked') return 'revoked';
  return 'denied';
}

export async function POST(request: Request) {
  const admitted = await admitProxyRequest(request, localPtyOpenRequestSchema, MAX_BODY_BYTES);
  if (!admitted.ok) return admitted.response;
  const body = admitted.body;

  const actor = credentialActor(body.actor.userId, body.actor.authentication);
  const gate = await gateLocalEnvBind({ envId: body.envId, requester: actor });
  if (!gate.ok) {
    loggers.api.warn('Local terminal refused at the gate', { envId: body.envId, refusal: gate.refusal, cause: gate.cause });
    return proxyJson(403, { ok: false, reason: endReasonForRefusal(gate.refusal), refusal: gate.refusal });
  }

  const registry = await getPtyChannelRegistry();
  const encoder = new TextEncoder();
  let sessionId: string | null = null;
  let finished = false;
  let keepalive: ReturnType<typeof setInterval> | null = null;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

  const emit = (event: LocalPtyEvent) => {
    if (finished || controllerRef === null) return;
    try {
      controllerRef.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    } catch {
      finished = true;
    }
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    if (keepalive !== null) clearInterval(keepalive);
    try {
      controllerRef?.close();
    } catch {
      // already closed
    }
  };

  const listener: PtyChannelListener = {
    onPending: ({ challengeId, expiresAt }) => emit({ type: 'pending', challengeId, expiresAt }),
    onOpened: (id) => {
      sessionId = id;
      emit({ type: 'opened', sessionId: id });
    },
    onData: (bytes) => emit({ type: 'data', dataB64: bytes.toString('base64') }),
    onExit: (code, reason) => {
      emit({ type: 'exit', code, reason });
      finish();
    },
  };

  // The caller went away (pane closed, realtime restarted): hang the terminal up, or stop waiting for its approval.
  const onAbort = () => {
    if (sessionId !== null) registry.close(sessionId);
    else registry.abandonPending(listener);
    finish();
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      keepalive = setInterval(() => {
        if (finished) return;
        try {
          controller.enqueue(encoder.encode(': ping\n\n'));
        } catch {
          finished = true;
        }
      }, KEEPALIVE_MS);
      request.signal.addEventListener('abort', onAbort, { once: true });
      void registry
        .open({
          envId: body.envId,
          principal: { userId: body.actor.userId, sessionId: body.workspaceId, conversationId: `shell:${body.shellId}` },
          cols: body.cols,
          rows: body.rows,
          ...(body.command !== undefined && { command: body.command }),
          ...(body.args !== undefined && { args: body.args }),
          listener,
        })
        .catch((error: unknown) => {
          loggers.api.error('Local terminal open failed', error instanceof Error ? error : new Error(String(error)));
          listener.onExit(null, 'error');
        });
    },
    cancel() {
      onAbort();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
