/**
 * Reaching the web instance that holds a machine's bridge socket (M2).
 *
 * A local env's socket terminates in exactly ONE web process — the one the
 * daemon's WebSocket landed on — and the bridge client can only send over a
 * socket it holds. Web can run several instances, so a request that must reach
 * the machine (a terminal's stream, its input, an approval's re-issue) may
 * land on the wrong one. The holder stamps itself on the env row at hello
 * (`drive_env_local.holderInstanceId`); any other instance answers with
 * `fly-replay: instance=<holder>` and the platform's proxy re-sends the same
 * request there. A replayed request is never replayed again (`fly-replay-src`
 * is set by the proxy), so a stale stamp costs one hop, never a loop.
 *
 * The decision is pure ({@link decideHolderRoute}); the stamp is a routing
 * hint and grants nothing — whichever instance serves the request runs every
 * check itself.
 */

/** This process's instance id on a platform that names instances; `null` elsewhere (one unnamed instance). */
export function currentWebInstanceId(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const id = env.FLY_MACHINE_ID?.trim();
  return id !== undefined && id.length > 0 ? id : null;
}

export type HolderRoute = { readonly kind: 'local' } | { readonly kind: 'replay'; readonly instanceId: string } | { readonly kind: 'not_connected' };

export interface HolderRouteInput {
  /** This instance holds an authorized socket for the env. */
  readonly hasLocalSocket: boolean;
  /** The env row's stamp. */
  readonly holderInstanceId: string | null;
  readonly selfInstanceId: string | null;
  /** The request already arrived by replay (`fly-replay-src`). */
  readonly alreadyReplayed: boolean;
}

/** Serve here, replay to the holder, or say the machine is not connected. */
export function decideHolderRoute(input: HolderRouteInput): HolderRoute {
  if (input.hasLocalSocket) return { kind: 'local' };
  if (input.holderInstanceId !== null && input.holderInstanceId !== input.selfInstanceId && input.selfInstanceId !== null && !input.alreadyReplayed) {
    return { kind: 'replay', instanceId: input.holderInstanceId };
  }
  return { kind: 'not_connected' };
}

/** Fly ids are lowercase hex; anything else is not something to put in a header. */
const INSTANCE_ID_RE = /^[a-z0-9]{1,64}$/;

/** The response the platform proxy turns into a re-send to `instanceId`. */
export function replayToInstance(instanceId: string): Response {
  if (!INSTANCE_ID_RE.test(instanceId)) return new Response(JSON.stringify({ ok: false, error: 'not_connected' }), { status: 409, headers: { 'content-type': 'application/json' } });
  return new Response(null, { status: 409, headers: { 'fly-replay': `instance=${instanceId}` } });
}

/** Where a request about `envId` should be served. */
export async function resolveHolderRoute(envId: string, request: Request): Promise<HolderRoute> {
  const [{ getAuthorizedEnvConnection }, { getDriveEnvStore }] = await Promise.all([import('@/lib/websocket/ws-env-connections'), import('@/lib/drive-envs/drive-envs-runtime')]);
  if (getAuthorizedEnvConnection(envId) !== undefined) return { kind: 'local' };
  const row = await (await getDriveEnvStore()).findLocalByEnvId(envId);
  return decideHolderRoute({
    hasLocalSocket: false,
    holderInstanceId: row?.holderInstanceId ?? null,
    selfInstanceId: currentWebInstanceId(),
    alreadyReplayed: request.headers.has('fly-replay-src'),
  });
}
