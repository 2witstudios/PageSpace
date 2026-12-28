/**
 * The WebSocket half of the preview proxy, as the realtime HTTP server's
 * `'upgrade'` handler.
 *
 * Every dependency is injected (the cookie key, the gather, the tunnel, the
 * token, the log) so the handler is a pure composition that tests drive with
 * fakes; `index.ts` binds the real ones. The rules it composes are the lib's:
 * host naming (`preview-host.ts`), cookie verification (`preview-grant.ts`),
 * the per-request gate (`preview-access.ts` → `decidePreviewForward`), the
 * header allowlist and the tunnel itself (`preview-ws-tunnel.ts`).
 *
 * Returns `true` when it took the socket (handled or refused), `false` when
 * the request was not for a preview host — then the caller's other upgrade
 * handling (socket.io) applies.
 */

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { DevPreviewHolderRef } from '@pagespace/lib/services/sandbox/preview/dev-preview-core';
import { parsePreviewHost } from '@pagespace/lib/services/sandbox/preview/preview-host';
import { readPreviewCookie, verifyPreviewCookie } from '@pagespace/lib/services/sandbox/preview/preview-grant';
import type { PreviewTarget } from '@pagespace/lib/services/sandbox/preview/preview-access';
import type { ActivityMeter } from '@pagespace/lib/services/sandbox/activity/activity-meter';
import { closesForCredits, endsRunningPreview, type PreviewPayerCheck } from '@pagespace/lib/services/sandbox/preview/preview-payer-gate';
import { buildPreviewAccessLog, buildPreviewUpstreamUrl, type HeaderMap } from '@pagespace/lib/services/sandbox/preview/preview-proxy-policy';
import { formatSocketHttpError, type TunnelSummary, type TunnelWebSocketUpgradeInput } from '@pagespace/lib/services/sandbox/preview/preview-ws-tunnel';

export interface PreviewUpgradeDeps {
  /** The configured apex, or null when the feature is dark (then no host is a preview host). */
  resolveApex(): string | null;
  cookieKey(): Buffer;
  resolveTarget(holder: DevPreviewHolderRef, userId: string, sessionId: string): Promise<PreviewTarget>;
  /** The payer check, asked again while a socket is open. */
  checkPayer: PreviewPayerCheck;
  /** Records the machine time an open socket uses, and renews the credit hold for it. */
  meter: Pick<ActivityMeter, 'fund' | 'begin'>;
  tunnel(input: TunnelWebSocketUpgradeInput): void;
  spritesToken(): string;
  log: {
    info(message: string, context?: Record<string, unknown>): void;
    warn(message: string, context?: Record<string, unknown>): void;
    error(message: string, error?: Error, context?: Record<string, unknown>): void;
  };
  now(): Date;
}

function flatten(headers: IncomingMessage['headers']): HeaderMap {
  const out: HeaderMap = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function refuse(socket: Duplex, status: number, reason: string): void {
  if (socket.writable) socket.write(formatSocketHttpError(status, reason));
  socket.destroy();
}

/** Pure, synchronous: the holder a preview-host upgrade names, or null. The dispatcher in `index.ts` uses this to pick ONE owner for the socket before anything is written to it. */
export function previewHolderForUpgrade(req: Pick<IncomingMessage, 'headers'>, apex: string | null): DevPreviewHolderRef | null {
  return apex === null ? null : parsePreviewHost(req.headers.host, apex);
}

export function buildPreviewUpgradeHandler(deps: PreviewUpgradeDeps) {
  return async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean> => {
    const path = req.url ?? '/';
    // The HOST decides, never the path: a previewed app may well run
    // Socket.IO at its default `/socket.io/`, and on a preview host that
    // upgrade belongs to the tunnel, not to PageSpace's own engine.io.
    const holder = previewHolderForUpgrade(req, deps.resolveApex());
    if (holder === null) return false;

    // `frame-ancestors` does not govern `new WebSocket()`, and a non-CHIPS
    // browser sends a plain SameSite=None cookie from any page, so a foreign
    // page could open a socket to a preview host with the user's cookie. The
    // browser's `Origin` on a WebSocket handshake is unforgeable from script:
    // it must be absent (a non-browser client, which then still needs the
    // cookie) or the preview host's own origin. Anything else is refused and
    // recorded.
    const origin = req.headers.origin;
    const ownOrigin = `https://${String(req.headers.host).split(':')[0].toLowerCase()}`;
    if (origin !== undefined && origin.toLowerCase() !== ownOrigin) {
      deps.log.warn('dev-preview: cross-origin websocket refused', { holderKind: holder.kind, holderId: holder.id, origin, audit: 'authz.access.denied' });
      refuse(socket, 403, 'Forbidden');
      return true;
    }
    const token = readPreviewCookie(req.headers.cookie);
    const verified = token === null ? null : verifyPreviewCookie(token, deps.cookieKey(), deps.now());
    if (verified === null || !verified.ok || verified.claims.holder.kind !== holder.kind || verified.claims.holder.id !== holder.id) {
      refuse(socket, 401, 'Unauthorized');
      return true;
    }
    const { userId, sessionId } = verified.claims;

    let target: PreviewTarget;
    try {
      // The session is re-checked inside the gather: a socket must not outlive
      // the session that opened it any more than an HTTP request may.
      target = await deps.resolveTarget(holder, userId, sessionId);
    } catch (error) {
      deps.log.error('dev-preview: upgrade gather failed', asError(error), { holderKind: holder.kind, holderId: holder.id });
      refuse(socket, 502, 'Bad Gateway');
      return true;
    }
    if (!('spriteUrl' in target)) {
      deps.log.info('dev-preview.access', buildPreviewAccessLog({ userId, holder, method: 'GET', path, outcome: 'refused', reason: target.decision.reason, status: target.decision.status, transport: 'websocket' }));
      refuse(socket, target.decision.status, target.decision.reason);
      return true;
    }

    const { activity, decision: { wake }, authorization: { wakeSubject } } = target;
    let upstreamUrl: URL;
    try {
      upstreamUrl = buildPreviewUpstreamUrl(target.spriteUrl, path);
    } catch (error) {
      deps.log.error('dev-preview: refused upstream', asError(error), { holderKind: holder.kind, holderId: holder.id });
      refuse(socket, 502, 'Bad Gateway');
      return true;
    }
    const endActivity = deps.meter.begin('preview', activity);
    try {
      deps.tunnel({
      clientSocket: socket,
      head,
      requestHeaders: flatten(req.headers),
      upstreamUrl,
      token: deps.spritesToken(),
      // THE SOCKET MAY NOT OUTLIVE THE COOKIE THAT OPENED IT. The gather runs
      // once, at upgrade; the idle cut alone never fires while HMR keeps
      // talking, so without a ceiling a tunnel authorized minutes ago would
      // keep piping into the sandbox after the session was revoked, the member
      // was removed from the drive, or the preview was switched off — all of
      // which the HTTP half refuses on its very next request. Tying it to the
      // cookie's own expiry makes the two halves agree: the client reconnects
      // and goes back through the gather, which is where every one of those
      // checks lives.
      maxLifetimeMs: Math.max(1, verified.claims.expiresAt - deps.now().getTime()),
      // The plan and the credits can change sooner than the cookie expires, so an open socket asks again on the payer check's interval.
      mayContinue: async () => !endsRunningPreview(await deps.checkPayer(wakeSubject)) && !closesForCredits(await deps.meter.fund('preview', activity)),
      onClose: (summary: TunnelSummary) => {
        endActivity();
        deps.log.info('dev-preview.access', buildPreviewAccessLog({
          userId,
          holder,
          method: 'GET',
          path,
          outcome: summary.outcome === 'established' ? 'forwarded' : 'upstream-error',
          reason: summary.refusedWhileOpen ? 'payer-ineligible' : summary.outcome,
          ...(summary.upstreamStatus !== undefined ? { status: summary.upstreamStatus } : {}),
          wake,
          bytesOut: summary.bytesToClient,
          durationMs: summary.durationMs,
          transport: 'websocket',
        }));
      },
      });
    } catch (error) {
      // Request construction can throw synchronously (a token that is not a
      // legal header value): answer the client rather than leak the socket.
      endActivity();
      deps.log.error('dev-preview: tunnel failed to start', asError(error), { holderKind: holder.kind, holderId: holder.id });
      refuse(socket, 502, 'Bad Gateway');
    }
    return true;
  };
}
