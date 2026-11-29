/**
 * The SPRITES substrate — D-19 / S3 Option 1, revised 2026-11-29: each agent
 * keeps its own Sprites (its own Firecracker VMs, up to `maxSlots` of them,
 * one per concurrent conversation) with the browser INSTALLED, and each
 * session gets a fresh worker and a fresh profile on one of them. An idle
 * Sprite pauses and bills only its disk, so the minute-long Chromium install
 * is paid once per agent instead of once per session (G6a probe #3). This is
 * the only file in the system that knows a browser session lives on Sprites.
 *
 * What it does with the platform, and what it deliberately never does:
 *  - Sprites are named by the agent's `machineId` and a slot: one principal's
 *    sessions reuse its own machines, never another's;
 *  - create a Sprite at the browser's real shape (2 vCPU / 2 GB, S3 §3.6), so
 *    metering bills what runs (R14);
 *  - install once, under a directory named by the bundle's digest
 *    (`planSpriteWorkerInstall`); a new release installs beside the old;
 *  - apply the DNS backstop (`planBrowserNetworkPolicy`) before the worker
 *    starts — the proxy in the worker is the control, this bounds it;
 *  - start the worker as a Sprite service on port 8080, configured only
 *    through its argv environment: session id, PUBLIC control key, pins.
 *    Nothing secret goes into the Sprite. The service command wipes the
 *    profile directory before the worker starts, so whatever a crashed
 *    worker left there is gone before the next session can see it;
 *  - reach the worker only through the Sprite URL with the org token, which
 *    stays in this closure (`send`); the edge answers anyone else with SSO;
 *  - `destroy` removes the worker service (whose SIGTERM handler closes the
 *    browser and deletes the profile), then kills any browser left and wipes
 *    the profile directory itself, and keeps the emptied Sprite;
 *  - NEVER checkpoint or snapshot a browser Sprite: a checkpoint could hold a
 *    live profile (R3), and restoring one is not a wipe (probe #3).
 *
 * The SDK is reached through the narrow structural {@link SpritesHost} and
 * {@link SpriteShell}, so this package takes no dependency on it; the
 * composition root passes adapters over a real `SpritesClient`.
 */
import { browserSubstrateBusy, type BrowserSessionKey, type BrowserSessionShape, type BrowserSessionSpec, type BrowserSubstrate, type ProvisionedBrowserSession, type WorkerRequest, type WorkerResponse } from './browser-substrate.ts';
import { BROWSER_MACHINE_SPRITE_PREFIX, browserMachineSpriteName } from './browser-sprite-name.ts';
import { decideBrowserSlot, isSlotAbandoned, type BrowserSlotObservation } from './decide-browser-slot.ts';
import { planBrowserNetworkPolicy, type BrowserNetworkPolicy } from './plan-browser-network-policy.ts';
import {
  formatSlotLease,
  parseSlotLease,
  planReadSlot,
  planSpriteWorkerInstall,
  planSwapSlotLease,
  planWipeProfiles,
  type SpriteWorkerInstallPlan,
} from './plan-sprite-worker-install.ts';

export type SpriteHandle = {
  readonly name: string;
  readonly url?: string;
  readonly updateNetworkPolicy: (policy: { rules: { domain?: string; action?: 'allow' | 'deny' }[] }) => Promise<void>;
  readonly createService: (serviceName: string, config: { cmd: string; args?: string[]; httpPort?: number }) => Promise<unknown>;
  readonly deleteService: (serviceName: string) => Promise<void>;
};

export type SpritesHost = {
  readonly createSprite: (name: string, config?: { ramMB?: number; cpus?: number }) => Promise<SpriteHandle>;
  /** Rejects when no Sprite has this name. */
  readonly getSprite: (name: string) => Promise<SpriteHandle>;
  /** Every Sprite with this name prefix, across pages, with its platform status (`running`, `warm`, `cold`). */
  readonly listSprites: (prefix: string) => Promise<readonly { readonly name: string; readonly status: string }[]>;
  readonly deleteSprite: (name: string) => Promise<void>;
};

/** Commands and files inside a Sprite, for the one-time install. */
export type SpriteShell = {
  /** Runs `script` under bash; short commands only (the install itself is detached). */
  readonly run: (spriteName: string, script: string) => Promise<{ readonly exitCode: number; readonly stdout: string }>;
  readonly writeFile: (spriteName: string, path: string, content: Uint8Array) => Promise<void>;
};

/** The worker's code as it is shipped into a Sprite. */
export type SpriteWorkerBundle = {
  readonly code: Uint8Array;
  /** Hex digest naming this build; a different build installs beside it. */
  readonly version: string;
  /** The exact playwright-core the bundle was built against. */
  readonly playwrightVersion: string;
};

export type SpritesSubstrateOptions = {
  readonly host: SpritesHost;
  readonly shell: SpriteShell;
  readonly bundle: SpriteWorkerBundle;
  /** The org token the Sprite URL requires. Held in this closure only. */
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
  readonly clock?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly shape?: BrowserSessionShape;
  /** How many sessions of one agent may run at once, each in its own Sprite. */
  readonly maxSlots?: number;
  /** A worker uninstructed this long no longer holds its slot. Keep it above the session client's idle timeout. */
  readonly reclaimAfterIdleMs?: number;
  readonly readyTimeoutMs?: number;
  readonly installTimeoutMs?: number;
};

const WORKER_SERVICE = 'pagespace-browser-worker';
const WORKER_PORT = 8080;
/** A paused Sprite wakes in seconds; one that does not answer by then has no worker. */
const HEALTH_TIMEOUT_MS = 10_000;
const INSTALL_POLL_MS = 3_000;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Claims lost to a racing web instance before giving up. */
const MAX_CLAIM_ATTEMPTS = 3;
/**
 * The worker service's command (`$0` is the entry). Sprites restart a service
 * whenever it exits, so a worker that ended itself leaves the ended marker
 * naming its session, and the restart idles instead of starting that
 * session's browser again (a marker naming another session is ignored).
 * Otherwise the profile root is wiped and the shell becomes the worker, so
 * the platform's SIGTERM reaches it directly.
 */
const WORKER_LAUNCH =
  'if [ "$(cat "$BROWSER_WORKER_ENDED_MARKER" 2>/dev/null)" = "$BROWSER_SESSION_ID" ]; then exec sleep infinity; fi; rm -rf -- "$BROWSER_PROFILE_ROOT" && mkdir -p -m 700 "$BROWSER_PROFILE_ROOT" && exec node "$0"';


const toSdkPolicy = (policy: BrowserNetworkPolicy): { rules: { domain?: string; action?: 'allow' | 'deny' }[] } => ({
  rules: policy.rules.map((rule) => ({ domain: rule.domain, action: rule.action })),
});

type Health = { readonly sessionId: string; readonly idleMs: number } | null;

export const createSpritesBrowserSubstrate = ({
  host,
  shell,
  bundle,
  token,
  fetchImpl = fetch,
  clock = Date.now,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  shape = { cpus: 2, memoryGB: 2 },
  maxSlots = 3,
  reclaimAfterIdleMs = 12 * 60 * 1000,
  readyTimeoutMs = 60_000,
  installTimeoutMs = 5 * 60 * 1000,
}: SpritesSubstrateOptions): BrowserSubstrate => {
  const plan: SpriteWorkerInstallPlan = planSpriteWorkerInstall({ version: bundle.version, playwrightVersion: bundle.playwrightVersion });
  const slots = Array.from({ length: maxSlots }, (_, slot) => slot);

  const sendVia = (sprite: SpriteHandle) => async (request: WorkerRequest): Promise<WorkerResponse> => {
    if (sprite.url === undefined) return { status: 503, body: '{"error":"sprite-url-missing"}' };
    const response = await fetchImpl(`${sprite.url}${request.path}`, {
      method: request.method,
      headers: { ...request.headers, authorization: `Bearer ${token}` },
      body: request.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS * 6),
    });
    return { status: response.status, body: await response.text() };
  };

  const sessionFor = (sessionId: string, sprite: SpriteHandle, provisionedAt: number): ProvisionedBrowserSession => ({
    sessionId,
    substrate: 'sprites',
    shape,
    provisionedAt,
    send: sendVia(sprite),
  });

  const healthOf = async (sprite: SpriteHandle): Promise<Health> => {
    if (sprite.url === undefined) return null;
    const response = await fetchImpl(`${sprite.url}/healthz`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    }).catch(() => null);
    if (response === null || response.status !== 200) return null;
    const body = (await response.json().catch(() => null)) as { sessionId?: unknown; idleMs?: unknown } | null;
    return typeof body?.sessionId === 'string' && typeof body.idleMs === 'number' ? { sessionId: body.sessionId, idleMs: body.idleMs } : null;
  };

  const run = async (name: string, script: string): Promise<string> => {
    const result = await shell.run(name, script);
    if (result.exitCode !== 0) throw new Error(`browser machine command failed (${result.exitCode})`);
    return result.stdout.trim();
  };

  type ObservedSlot = { readonly name: string; readonly sprite: SpriteHandle | null; readonly lease: string; readonly observation: BrowserSlotObservation };

  /** One kept Sprite: its lease, whether its worker ended itself, how long it has been quiet, and whether its worker answers. */
  const observeSprite = async (name: string, sprite: SpriteHandle): Promise<ObservedSlot> => {
    const lines = (await run(name, planReadSlot(plan))).split('\n');
    const field = (key: string): string => (lines.find((line) => line.startsWith(`${key}=`)) ?? `${key}=`).slice(key.length + 1).trim();
    const raw = field('lease');
    if (raw === '') return { name, sprite, lease: '', observation: { kind: 'free' } };
    const lease = parseSlotLease(raw);
    // Not a lease this code writes: leave the slot alone rather than guess.
    if (lease === null) return { name, sprite, lease: raw, observation: { kind: 'unknown' } };
    const quietSeconds = Number(field('quiet'));
    const health = await healthOf(sprite);
    return {
      name,
      sprite,
      lease: formatSlotLease(lease),
      observation: {
        kind: 'held',
        lease: { state: lease.state, sessionId: lease.sessionId },
        quietMs: Number.isFinite(quietSeconds) ? Math.max(0, quietSeconds * 1000) : 0,
        worker: health !== null && health.sessionId === lease.sessionId ? { idleMs: health.idleMs } : null,
        ended: field('ended') === lease.sessionId,
      },
    };
  };

  const observe = async (machineId: string): Promise<readonly ObservedSlot[]> =>
    Promise.all(
      slots.map(async (slot) => {
        const name = browserMachineSpriteName(machineId, slot);
        const sprite = await host.getSprite(name).catch(() => null);
        if (sprite === null) return { name, sprite, lease: '', observation: { kind: 'absent' } as const };
        // A Sprite that cannot be read is left alone; it must not stop the agent's other slots.
        return observeSprite(name, sprite).catch(() => ({ name, sprite, lease: '', observation: { kind: 'unknown' } as const }));
      }),
    );

  /** Compare-and-set on a slot's lease; `true` when this call changed it. */
  /** Only the last line counts: a login shell may print before the script does. */
  const swapLease = async (name: string, expected: string, next: string, quietAtLeastSeconds?: number): Promise<boolean> =>
    (await run(name, planSwapSlotLease(expected, next, quietAtLeastSeconds === undefined ? {} : { quietAtLeastSeconds, heartbeat: plan.heartbeat })))
      .split('\n')
      .pop()
      ?.trim() === 'won';

  /** Installs this bundle's worker and Chromium unless already there. Idempotent; one install at a time per Sprite. */
  const ensureInstalled = async (sprite: SpriteHandle): Promise<void> => {
    if ((await run(sprite.name, plan.check)) === 'ready') return;
    await run(sprite.name, plan.prepare);
    await shell.writeFile(sprite.name, plan.entry, bundle.code);
    // A kept Sprite carries its last session's pins; the install needs the
    // package registry and the browser download, which the public web allows.
    await sprite.updateNetworkPolicy(toSdkPolicy(planBrowserNetworkPolicy({ allowedOrigins: null })));
    await run(sprite.name, plan.start);
    const deadline = clock() + installTimeoutMs;
    while (clock() < deadline) {
      await sleep(INSTALL_POLL_MS);
      const status = await run(sprite.name, plan.poll);
      if (status === 'pending') continue;
      if (status === '0' && (await run(sprite.name, plan.check)) === 'ready') return;
      const log = await shell.run(sprite.name, plan.log).then((result) => result.stdout, () => '');
      throw new Error(`browser install failed in its Sprite (${status}): ${log.slice(-500)}`);
    }
    throw new Error('browser install did not finish in time');
  };

  /** Stops the worker and leaves no browser process or profile behind. Only a lease holder calls this. */
  const empty = async (sprite: SpriteHandle): Promise<void> => {
    await sprite.deleteService(WORKER_SERVICE).catch(() => undefined);
    await run(sprite.name, planWipeProfiles(plan));
  };

  const waitServing = async (sprite: SpriteHandle, sessionId: string): Promise<void> => {
    const deadline = clock() + readyTimeoutMs;
    while (clock() < deadline) {
      if ((await healthOf(sprite))?.sessionId === sessionId) return;
      await sleep(1_000);
    }
    throw new Error('browser worker did not become healthy in its Sprite');
  };

  /** Takes the slot's lease (from exactly what was observed), then sets the slot up for this session. `lost` when another claim won it. */
  const claim = async (spec: BrowserSessionSpec, slot: ObservedSlot, create: boolean): Promise<ProvisionedBrowserSession | 'lost'> => {
    const provisionedAt = clock();
    const sprite = create ? await host.createSprite(slot.name, { cpus: shape.cpus, ramMB: shape.memoryGB * 1024 }).catch(() => null) : slot.sprite;
    // A racing create of the same name failed here: the other claim owns that Sprite.
    if (sprite === null) return 'lost';
    const lease = formatSlotLease({ state: 'own', sessionId: spec.sessionId, takenAt: clock() });
    if (!(await swapLease(slot.name, slot.lease, lease))) return 'lost';
    // From here this call holds the slot: nobody else evicts, installs or starts on it.
    try {
      await ensureInstalled(sprite);
      await empty(sprite);
      await run(sprite.name, `rm -f ${plan.endedMarker}`);
      await sprite.updateNetworkPolicy(toSdkPolicy(planBrowserNetworkPolicy({ allowedOrigins: spec.allowedOrigins })));
      const env = [
        `BROWSER_SESSION_ID=${spec.sessionId}`,
        `BROWSER_CONTROL_PUBLIC_KEY=${spec.controlPublicKey}`,
        'BROWSER_WORKER_HOST=0.0.0.0',
        `BROWSER_WORKER_PORT=${WORKER_PORT}`,
        `BROWSER_PROFILE_ROOT=${plan.profileRoot}`,
        `BROWSER_WORKER_ENDED_MARKER=${plan.endedMarker}`,
        `BROWSER_WORKER_HEARTBEAT=${plan.heartbeat}`,
        'NODE_ENV=production',
        ...(spec.allowedOrigins === null ? [] : [`BROWSER_ALLOWED_ORIGINS=${JSON.stringify(spec.allowedOrigins)}`]),
      ];
      await sprite.createService(WORKER_SERVICE, { cmd: 'env', args: [...env, 'bash', '-c', WORKER_LAUNCH, plan.entry], httpPort: WORKER_PORT });
      await waitServing(sprite, spec.sessionId);
      return sessionFor(spec.sessionId, sprite, provisionedAt);
    } catch (error) {
      // Leave nothing running or on disk, then give the slot back — or, for a
      // Sprite this call created, delete it: no one else can be on it.
      await empty(sprite).catch(() => undefined);
      if (create) await host.deleteSprite(slot.name).catch(() => undefined);
      else await swapLease(slot.name, lease, '').catch(() => undefined);
      throw error;
    }
  };

  const provision = async (spec: BrowserSessionSpec): Promise<ProvisionedBrowserSession> => {
    if (!SESSION_ID.test(spec.sessionId)) throw new Error('browser session id is not well formed');
    for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt++) {
      const observed = await observe(spec.machineId);
      const decision = decideBrowserSlot({ sessionId: spec.sessionId, slots: observed.map((slot) => slot.observation), reclaimAfterIdleMs });
      if (decision.action === 'busy') {
        throw browserSubstrateBusy(`This agent already has ${maxSlots} browser${maxSlots === 1 ? '' : 's'} open in other conversations. Finish one of them, or try again in a few minutes.`);
      }
      const slot = observed[decision.slot]!;
      if (decision.action === 'reuse') return sessionFor(spec.sessionId, slot.sprite!, clock());
      const claimed = await claim(spec, slot, decision.create);
      if (claimed !== 'lost') return claimed;
    }
    throw new Error('browser machine claims kept losing to other sessions');
  };

  const heldBy = (slot: ObservedSlot, sessionId: string): boolean =>
    slot.observation.kind === 'held' && slot.observation.lease.state === 'own' && slot.observation.lease.sessionId === sessionId;

  const find = async (key: BrowserSessionKey): Promise<ProvisionedBrowserSession | null> => {
    const slot = (await observe(key.machineId)).find((observed) => heldBy(observed, key.sessionId));
    return slot?.sprite === null || slot === undefined ? null : sessionFor(key.sessionId, slot.sprite, clock());
  };

  /**
   * Empties a slot whose lease reads `lease`: mark it draining (so no one claims it meanwhile), empty it, free it.
   * `onlyIfQuiet` (the reaper) re-checks under the lease lock that the session is still quiet, unless it ended itself.
   */
  const drain = async (slot: ObservedSlot, sessionId: string, onlyIfQuiet = false): Promise<boolean> => {
    if (slot.sprite === null) return false;
    const draining = formatSlotLease({ state: 'drain', sessionId, takenAt: clock() });
    const ended = slot.observation.kind === 'held' && slot.observation.ended;
    const guard = onlyIfQuiet && !ended ? Math.ceil(reclaimAfterIdleMs / 1000) : undefined;
    if (!(await swapLease(slot.name, slot.lease, draining, guard))) return false;
    await empty(slot.sprite);
    await swapLease(slot.name, draining, '');
    return true;
  };

  const destroy = async (key: BrowserSessionKey): Promise<void> => {
    const observed = await observe(key.machineId).catch(() => []);
    // Only the slot this session still holds: a slot since reclaimed by another session is not ours to stop.
    await Promise.all(observed.filter((slot) => heldBy(slot, key.sessionId)).map((slot) => drain(slot, key.sessionId).catch(() => false)));
  };

  /**
   * Empties every browser Sprite whose session is over — the sweep for
   * sessions their web process can no longer end (it restarted, or was
   * redeployed). Returns how many slots it emptied.
   */
  const reap = async (): Promise<number> => {
    const sprites = await host.listSprites(BROWSER_MACHINE_SPRITE_PREFIX).catch(() => []);
    let emptied = 0;
    // Every Sprite is checked, asleep or not: a sleeping one may hold the profile of a session no
    // web process remembers (a sleeping worker cannot time itself out), and checking is a short wake.
    for (const { name } of sprites) {
      const sprite = await host.getSprite(name).catch(() => null);
      if (sprite === null) continue;
      const slot = await observeSprite(name, sprite).catch(() => null);
      if (slot === null || slot.observation.kind !== 'held' || !isSlotAbandoned(slot.observation, reclaimAfterIdleMs)) continue;
      if (await drain(slot, slot.observation.lease.sessionId, true).catch(() => false)) emptied += 1;
    }
    return emptied;
  };

  return { substrate: 'sprites', shape, provision, find, destroy, reap };
};
