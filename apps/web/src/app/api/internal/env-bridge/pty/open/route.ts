/**
 * POST /api/internal/env-bridge/pty/open — open a terminal on a local
 * environment's machine and stream its whole life back (M2).
 *
 * SERVER-TO-SERVER ONLY: the caller is `apps/realtime`, which owns the pane.
 * The HMAC over the raw body authenticates the realtime SERVICE; the person
 * the body names is then authorized here, from scratch, by the same gate a
 * session spawn and every provision run (`gateLocalEnvBind`: the flag, the
 * code-execution tier, [D-6] owner-only, the machine connected), plus the
 * computer's stored level (`gateLocalEnvTerminal`, LEN-20). Only then is
 * a `grant_pty_open` signed — and it goes through the bridge client's full
 * sign path (server policy, Stop, revoke, the audit row first).
 *
 * The response is `text/event-stream`, one JSON `data:` line per event
 * (`localPtyEventSchema`): `pending` while the owner must approve, then
 * `opened`, `data`…, and a final `exit`. Closing the request hangs the
 * terminal up — including one whose open, or whose owner approval, is still in
 * flight (`registry.abandon`). A reader that falls more than
 * `MAX_QUEUED_BYTES` behind ends its terminal as `stalled`: the alternative is
 * holding a runaway shell's output in this process without bound. An
 * instance that does not hold the machine's socket replays the request to the
 * one that does (`admitProxyRequest`).
 */
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { localPtyOpenRequestSchema, type LocalPtyEndReason, type LocalPtyEvent } from '@pagespace/lib/agent-workspaces/local-pty-contract';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { gateLocalEnvTerminal } from '@/lib/drive-envs/drive-envs-runtime';
import { ownerShellConversationId } from '@/lib/drive-envs/asking-agent';
import { getPtyChannelRegistry, type PtyChannelListener } from '@/lib/env-bridge/pty-channels';
import { admitProxyRequest, proxyJson } from '@/lib/env-bridge/pty-proxy';

export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 16 * 1024;
const KEEPALIVE_MS = 15_000;
/** Where the stream starts reporting backpressure, and how far past it a reader may fall before its terminal is ended. */
const QUEUE_HIGH_WATER_BYTES = 256 * 1024;
const MAX_QUEUED_BYTES = 8 * 1024 * 1024;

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
  // The bind gate AND the computer's stored level: no terminal opens on a Files only computer (LEN-20).
  const gate = await gateLocalEnvTerminal({ envId: body.envId, requester: actor });
  if (!gate.ok) {
    loggers.api.warn('Local terminal refused at the gate', { envId: body.envId, refusal: gate.refusal, cause: gate.cause });
    return proxyJson(403, { ok: false, reason: endReasonForRefusal(gate.refusal), refusal: gate.refusal });
  }

  const assistantConversationId = body.assistantConversationId;
  const authorizeAssistantRequest = assistantConversationId ? async () => {
    const [{ findSessionRecord }, { canAssistantUseLocalEnvironment }] = await Promise.all([
      import('@/lib/agent-workspaces/agent-workspaces-runtime'),
      import('@/lib/drive-envs/assistant-environment-policy'),
    ]);
    // The shell's OWN workspace, not the conversation's: an assistant may open
    // a shell on an environment its conversation is not bound to (#3318). It
    // must be this person's active workspace on this computer, and whether
    // THIS conversation may use the computer is asked fresh right after.
    const workspace = await findSessionRecord(body.workspaceId);
    return workspace !== null && workspace.endedAt === null && workspace.envId === body.envId && workspace.ownerId === actor.userId &&
      await canAssistantUseLocalEnvironment(actor, assistantConversationId, body.envId);
  } : undefined;

  const registry = await getPtyChannelRegistry();
  const encoder = new TextEncoder();
  /** No more events may be written (the stream is closed, or the reader is gone). */
  let closed = false;
  /** The terminal has been let go of: timers cleared, registry told. Runs once, whatever closed the stream first. */
  let released = false;
  let keepalive: ReturnType<typeof setInterval> | null = null;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

  const listener: PtyChannelListener = {
    onPending: ({ challengeId, expiresAt }) => emit({ type: 'pending', challengeId, expiresAt }),
    onOpened: (sessionId, approved) => emit({ type: 'opened', sessionId, approved }),
    onData: (bytes) => {
      // Output the reader is not taking is held here, in this process: past the budget the terminal is ended rather than held without bound.
      const backlog = controllerRef?.desiredSize;
      if (backlog !== null && backlog !== undefined && backlog < -MAX_QUEUED_BYTES) {
        loggers.api.warn('Local terminal reader stalled — terminal ended', { envId: body.envId, queuedBytes: -backlog });
        emit({ type: 'exit', code: null, reason: 'stalled' });
        release();
        return;
      }
      emit({ type: 'data', dataB64: bytes.toString('base64') });
    },
    onExit: (code, reason) => {
      emit({ type: 'exit', code, reason });
      release();
    },
  };

  function emit(event: LocalPtyEvent): void {
    if (closed || controllerRef === null) return;
    try {
      controllerRef.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    } catch {
      closed = true;
    }
  }

  /** Stop the keepalive, end the stream, and let go of the terminal (hang it up if it is live, or forget its open if it is not yet). */
  function release(): void {
    if (released) return;
    released = true;
    if (keepalive !== null) clearInterval(keepalive);
    request.signal.removeEventListener('abort', release);
    // Whatever ended the terminal has already said so on the stream; the hang-up below writes nothing more.
    const wasClosed = closed;
    closed = true;
    registry.abandon(listener);
    if (wasClosed) return;
    try {
      controllerRef?.close();
    } catch {
      // already closed by the reader
    }
  }

  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controllerRef = controller;
        keepalive = setInterval(() => {
          // A reader that has not taken what is queued needs no ping (it is not idle, it is behind): skipping it keeps the queue bounded by output alone.
          if (closed || (controller.desiredSize !== null && controller.desiredSize <= 0)) return;
          try {
            controller.enqueue(encoder.encode(': ping\n\n'));
          } catch {
            closed = true;
          }
        }, KEEPALIVE_MS);
        // The caller went away (pane closed, realtime restarted): hang the terminal up, or stop waiting for its approval.
        request.signal.addEventListener('abort', release, { once: true });
        // An abort while the gate or the registry was awaited fired before the listener existed: nothing to open for.
        if (request.signal.aborted) {
          release();
          return;
        }
        void registry
          .open({
            envId: body.envId,
            principal: { userId: body.actor.userId, sessionId: body.workspaceId, conversationId: assistantConversationId ?? ownerShellConversationId(body.shellId) },
            ...(authorizeAssistantRequest && { authorizeAssistantRequest }),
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
        closed = true;
        release();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: QUEUE_HIGH_WATER_BYTES }),
  );

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
