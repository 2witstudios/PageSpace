/**
 * Dev-preview DETECTION — the loop that turns `ports/watch` frames into
 * relay effects and rows, for ONE holder's sprite.
 *
 *   frame ──► listeners (bookkeeping) ──► classifyDetectedDevServer
 *         ──► planDevServerService (the core, pure)
 *         ──► applyDevServerServicePlan (the effects) ──► holder-keyed upsert
 *
 * Every decision is the core's. This module only gathers the core's inputs —
 * the row for the holder, the relay as the services API reports it, the
 * live instance id the handle carries, the listener snapshot it has
 * accumulated — and carries out the plan. In particular it does NOT decide
 * whether an unlisted port should displace a working preview (the core's
 * thrash guard), whether a user-stopped preview may be restarted (the core
 * honours `stoppedByUserAt`), or whether a row for a dead instance means
 * anything (the core ignores it). If any of those look wrong, the fix is in
 * `dev-preview-core.ts`, where it is pure and mutation-tested.
 *
 * WHEN IT RUNS. The detector is attached by the realtime tier for a sprite
 * that is known to be AWAKE — a shell just opened on it, or the web tier just
 * ensured it — and it lives as long as the watch channel does (plus the
 * caller's bounded reconnects). It never wakes a sprite to look: the only
 * exec it ever issues is the relay-runtime probe, and that is issued only on
 * the effect path, right after a port was observed to open (so the sprite is
 * awake by definition), and cached for the instance.
 *
 * SERIALIZED. Frames are processed one at a time in arrival order: a plan is
 * computed against the state the previous plan left behind, never against a
 * snapshot two frames old. A failed frame is logged and dropped; the next
 * frame plans afresh from the database and the services API (both of which
 * the failed effect may have partly changed — the core handles a relay that
 * is defined but whose row is missing, and vice versa).
 */

import type { SandboxHandle, SandboxServiceInfo } from '../sandbox-host';
import {
  classifyDetectedDevServer,
  isUnclaimedDetection,
  planDevServerService,
  KNOWN_DEV_SERVER_PORTS,
  type DevPreviewHolderRef,
  type DevServerClassification,
  type ListeningPort,
} from './dev-preview-core';
import { applyDevServerServicePlan, probeRelayRuntime, type AppliedDevServerServicePlan } from './dev-preview-effects';
import { unlocked, type DevPreviewLock } from './dev-preview-lock';
import type { DevPreviewRecord, DevPreviewStore } from './dev-preview-store';
import { PREVIEW_RELAY_SERVICE_NAME, type PreviewRelayRuntime } from './preview-relay';
import type { PortsWatchFrame } from './ports-watch';

export interface DevPreviewDetectorLog {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, error?: Error, context?: Record<string, unknown>): void;
}

export interface DevPreviewDetectorDeps {
  holder: DevPreviewHolderRef;
  /** The handle for the holder's LIVE sprite: instance identity, the services API, and exec (for the one runtime probe). */
  handle: Pick<SandboxHandle, 'sandboxId' | 'spriteInstanceId' | 'services' | 'exec'>;
  store: DevPreviewStore;
  now: () => Date;
  log: DevPreviewDetectorLog;
  /** Test seam; production probes with `probeRelayRuntime`. */
  probeRuntime?: (exec: SandboxHandle['exec']) => Promise<PreviewRelayRuntime>;
  /**
   * Serializes this holder's read → plan → apply against the WEB tier's user
   * actions. Defaults to no serialization so the pure unit surface needs no
   * Postgres; the realtime binding supplies the real advisory lock.
   */
  lock?: DevPreviewLock;
  /**
   * Test seam for {@link DEFERRED_RETRY_DELAYS_MS}; production uses
   * `setTimeout`. Returns its own canceller so the detector never has to know
   * what a timer handle is.
   */
  schedule?: (run: () => void, ms: number) => () => void;
}

export interface DevPreviewDetector {
  /** Feed one watch frame. Resolves when its effects (if any) have landed; never rejects. */
  onFrame(frame: PortsWatchFrame): Promise<void>;
  /**
   * The listener set as accumulated by the CURRENT connection, or `null`
   * when no `port_list` has been APPLIED since the last
   * {@link DevPreviewDetector.invalidateSnapshot} — before the first
   * snapshot, and between a socket drop and the next connection's snapshot.
   * Only an applied snapshot describes the connection; a frame that has
   * arrived but sits behind the serialized chain does not, and handing the
   * pre-snapshot set out as known would let a render call 8080 free (or a
   * resume start a relay onto an occupied port). `null` renders as "slot
   * unknown", never as "free".
   */
  listeners(): ListeningPort[] | null;
  /**
   * The watch connection dropped: the accumulated set no longer describes a
   * live connection. Takes effect IMMEDIATELY — a `listeners()` between the
   * close and the next connection's snapshot must not be answered from the
   * dead connection's set, so this cannot wait behind queued frame work.
   * Frames already enqueued are tagged with the epoch they arrived in, so a
   * `port_list` from the closed connection that applies afterwards cannot
   * mark the NEXT connection's snapshot known either.
   */
  invalidateSnapshot(): void;
}

/**
 * How long to wait before re-attempting a reconcile the holder's lock refused.
 *
 * A deferred frame USED TO BE DROPPED, and the claim that "the next frame or
 * the backstop sweep converges" was simply false in the one case that matters:
 * a dev server binds once and then sits quiet, so there is no next frame; the
 * sweep's candidate query requires `stoppedByUserAt IS NOT NULL AND
 * relayServiceName IS NOT NULL`, so a preview that never STARTED is invisible
 * to it; a healthy watcher is never recycled, so no reconnect snapshot
 * arrives; and the status read plans nothing. The user's dev server was
 * running, the preview never appeared, and nothing ever tried again.
 *
 * Three attempts across ~21s, well past the lock's own ~350ms budget — the
 * contention this covers is another tier mid-reconcile, or a degraded lock
 * pool, both of which resolve in seconds or not at all. Bounded on purpose: a
 * preview that cannot start is not worth an unbounded timer, and every other
 * path (a new frame, a reconnect, a user click) still converges it.
 */
export const DEFERRED_RETRY_DELAYS_MS = [1_000, 5_000, 15_000] as const;

type Detected = Extract<DevServerClassification, { kind: 'dev-server' }>;

export function createDevPreviewDetector(deps: DevPreviewDetectorDeps): DevPreviewDetector {
  const { holder, handle, store, now, log } = deps;
  const probe = deps.probeRuntime ?? probeRelayRuntime;
  const lock = deps.lock ?? unlocked;
  const schedule = deps.schedule ?? ((run: () => void, ms: number) => {
    const handle = setTimeout(run, ms);
    return () => { clearTimeout(handle); };
  });
  const listeners = new Map<number, ListeningPort>();
  /** True once a `port_list` has been applied and no invalidation has landed since. */
  let snapshotKnown = false;
  /**
   * Bumped by every invalidation. A frame carries the epoch it ARRIVED in, so
   * work that applies after its connection died cannot claim the snapshot.
   */
  let epoch = 0;
  let runtime: PreviewRelayRuntime | undefined;
  let chain: Promise<void> = Promise.resolve();
  /** Cancels the pending deferred-reconcile retry, or `null` when none is armed. */
  let cancelRetry: (() => void) | null = null;
  /**
   * Bumped by every cancel. A fired retry captures the generation it was armed
   * in and re-checks it once it reaches the front of the chain, because
   * `cancelRetry` is already `null` by then — firing is not running, and
   * between the two a newer frame can reconcile and be superseded by the very
   * work it was supposed to replace.
   */
  let retryGeneration = 0;
  /** The port the pending retry would act on, so a close of THAT port can cancel it. */
  let pendingRetryPort: number | null = null;

  const context = () => ({ holderKind: holder.kind, holderId: holder.id, spriteInstanceId: handle.spriteInstanceId });

  /**
   * The authoritative read → plan → apply, serialized per holder against the
   * web tier's stop/resume (`dev-preview-lock.ts`). Only this is locked: the
   * listener bookkeeping and `classifyDetectedDevServer` above are pure and
   * in-process, and holding a Postgres connection across them would pin it to
   * work that changes nothing.
   *
   * A bounded retry rather than a bare try-lock, because frames are not
   * guaranteed to recur — a `port_opened` for a server that then sits quiet is
   * often the last frame for minutes, so dropping one can mean the preview
   * silently never appears. Past the budget the frame is DEFERRED and a
   * bounded retry is armed ({@link DEFERRED_RETRY_DELAYS_MS}) — nothing else
   * would converge it, which is what made dropping it a silent failure.
   */
  async function reconcile(detected: Detected | null, attempt = 0): Promise<AppliedDevServerServicePlan> {
    const outcome = await lock(holder, () => reconcileLocked(detected));
    if (outcome.outcome === 'acquired') {
      cancelDeferredRetry();
      return outcome.result;
    }
    armDeferredRetry(detected, attempt);
    return { action: 'deferred', reason: 'reconcile-in-progress' };
  }

  /**
   * Re-attempt a refused reconcile. Cancelled by anything that supersedes it:
   * a new frame (which reconciles with fresher facts), and
   * `invalidateSnapshot` (the connection died, so this retry's premise is
   * gone and the next connection's `port_list` reconciles anyway).
   *
   * The retry re-reads the relay and the row inside the lock, and plans
   * against `snapshotKnown` as it is AT THAT MOMENT — so a retry that fires
   * after the snapshot went unknown refuses with `slot-unknown` rather than
   * starting a relay blind. It carries the classification forward only
   * because a quiet dev server will not re-announce itself.
   */
  function armDeferredRetry(detected: Detected | null, attempt: number): void {
    cancelDeferredRetry();
    const delay = DEFERRED_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) {
      log.warn('dev-preview: giving up on a deferred reconcile', { ...context(), attempts: DEFERRED_RETRY_DELAYS_MS.length });
      return;
    }
    // Captured AFTER the cancel above, which is what bumps the counter.
    const generation = retryGeneration;
    pendingRetryPort = detected?.port ?? null;
    cancelRetry = schedule(() => {
      // Fired, but not yet run: everything from here is queued behind whatever
      // is already on the chain, and `cancelRetry` no longer refers to it.
      cancelRetry = null;
      const next = chain
        .then(async () => {
          // The generation is the ONLY thing that can stop a fired retry. A
          // newer frame that reconciled while this sat in the queue has
          // already cancelled — running now would re-point the relay back to
          // the port the newer frame moved away from.
          if (generation !== retryGeneration) {
            log.info('dev-preview: deferred retry superseded', { ...context(), attempt: attempt + 1 });
            return;
          }
          const applied = await reconcile(detected, attempt + 1);
          log.info('dev-preview: deferred reconcile retried', { ...context(), attempt: attempt + 1, applied: applied.action });
        })
        .catch((error: unknown) => {
          log.error('dev-preview: deferred retry failed', error instanceof Error ? error : new Error(String(error)), context());
        });
      chain = next;
    }, delay);
  }

  function cancelDeferredRetry(): void {
    // Unconditional: a retry that has FIRED has already dropped its canceller,
    // and the bump is the only thing that still reaches it.
    retryGeneration += 1;
    pendingRetryPort = null;
    if (cancelRetry === null) return;
    cancelRetry();
    cancelRetry = null;
  }

  async function reconcileLocked(detected: Detected | null): Promise<AppliedDevServerServicePlan> {
    const [relay, row] = await Promise.all([handle.services.get(PREVIEW_RELAY_SERVICE_NAME), store.findByHolder(holder)]);
    const input = {
      liveInstanceId: handle.spriteInstanceId,
      sandboxId: handle.sandboxId,
      row,
      holder,
      detected,
      relay,
      listeners: [...listeners.values()],
      // UNKNOWN IS NEVER 'FREE', here too. The accumulated set is only a
      // current picture of the sprite once THIS connection's `port_list` has
      // landed; before that — or after `invalidateSnapshot` on a drop, while
      // a frame is still queued on the chain — it is a dead connection's
      // leftovers. Handing it over as if it were current is exactly what
      // `slot-unknown` was added to prevent: the core would read 8080 as free
      // and start a relay that cannot bind.
      listenersKnown: snapshotKnown,
      now: now(),
    };
    let plan = planDevServerService({ ...input, relayRuntime: runtime });
    // The runtime is probed lazily: only when a plan is about to START a
    // relay and no runtime has been chosen for this instance yet. Re-planning
    // with the answer is pure and cheap; probing on every frame is an exec on
    // every frame.
    const startsRelay = (plan.action === 'start-relay' && plan.via === 'create') || plan.action === 'replace-relay';
    if (startsRelay && runtime === undefined) {
      runtime = await probe(handle.exec);
      plan = planDevServerService({ ...input, relayRuntime: runtime });
    }
    return applyDevServerServicePlan({ plan, services: handle.services, store });
  }

  /**
   * The row's port is gone. If nobody shared or picked it, drop the row, so
   * the UI stops naming a server that has exited. A later `port_opened`
   * records it afresh.
   *
   * Not under the holder's lock: `forgetDetection` is one conditional DELETE,
   * so a user action that lands first wins without it, and a contended lock
   * would have left the stale row behind.
   */
  async function forgetIfUnclaimed(row: DevPreviewRecord | null): Promise<boolean> {
    const spriteInstanceId = handle.spriteInstanceId;
    if (row === null || spriteInstanceId === null || row.spriteInstanceId !== spriteInstanceId) return false;
    if (!isUnclaimedDetection(row)) return false;
    const forgotten = await store.forgetDetection({ holder, port: row.targetPort, spriteInstanceId });
    if (forgotten) log.info('dev-preview: port gone, detection dropped', { ...context(), port: row.targetPort });
    return forgotten;
  }

  /** The dev servers among the ports bound now, best first: known dev ports, then unlisted ones, lowest port first. */
  function detectCandidates(relay: SandboxServiceInfo | null): Detected[] {
    return [...listeners.values()]
      .map((port) => classifyDetectedDevServer({ event: { type: 'port_opened', ...port }, relay }))
      .filter((c): c is Detected => c.kind === 'dev-server')
      .sort((a, b) => Number(KNOWN_DEV_SERVER_PORTS.has(b.port)) - Number(KNOWN_DEV_SERVER_PORTS.has(a.port)) || a.port - b.port);
  }

  async function handle_(frame: PortsWatchFrame, frameEpoch: number): Promise<void> {
    if (frame.type === 'port_list') {
      listeners.clear();
      for (const port of frame.ports) listeners.set(port.port, port);
      // Only this connection's own snapshot may mark the set known.
      if (frameEpoch === epoch) snapshotKnown = true;
      // A snapshot is every port bound BEFORE we attached. Classify each
      // against the current relay and plan ONE candidate: the row's own
      // target if it is still listening (a reconnect must never re-point a
      // working preview), else the lowest known dev port, else the lowest
      // unlisted one. Planning every candidate in turn would let a second
      // KNOWN port displace the first — the core's thrash guard only shields
      // a known target from UNLISTED newcomers. With no candidate, the core
      // converges the relay on the row's target (or does nothing).
      const [relay, row] = await Promise.all([handle.services.get(PREVIEW_RELAY_SERVICE_NAME), store.findByHolder(holder)]);
      // Before planning: with no candidate, the reconcile below would only
      // re-record the vanished port. A list from a connection that has since
      // dropped is not fresh, so it proves nothing is gone.
      if (frameEpoch === epoch && row !== null && !listeners.has(row.targetPort)) await forgetIfUnclaimed(row);
      const candidates = detectCandidates(relay);
      const current = row === null ? undefined : candidates.find((c) => c.port === row.targetPort);
      const chosen = current ?? candidates[0] ?? null;
      const applied = await reconcile(chosen);
      log.info('dev-preview: snapshot reconciled', { ...context(), ...(chosen ? { port: chosen.port } : {}), applied: applied.action });
      return;
    }

    if (frame.type === 'port_closed') {
      // Best-effort on the wire (spike §5, §9): never a relay
      // teardown. It clears bookkeeping, and an unclaimed detection (below).
      listeners.delete(frame.port);
      // ...except for a pending retry FOR THIS PORT, which is now known to be
      // for a server that has gone. The planner takes `detected.port` without
      // requiring it to still be listening, so letting that retry run would
      // create a relay and a row pointing at nothing. A close of any OTHER
      // port still leaves the retry alone — that distinction is the whole
      // reason `onFrame` does not cancel blindly.
      if (pendingRetryPort === frame.port) {
        log.info('dev-preview: deferred retry cancelled, its port closed', { ...context(), port: frame.port });
        cancelDeferredRetry();
      }
      const row = await store.findByHolder(holder);
      if (row?.targetPort !== frame.port || !(await forgetIfUnclaimed(row))) return;
      // A server this one displaced may still be listening, and will not
      // announce itself again. Only a current snapshot can say so.
      if (!snapshotKnown) return;
      const [next] = detectCandidates(await handle.services.get(PREVIEW_RELAY_SERVICE_NAME));
      if (next === undefined) return;
      const applied = await reconcile(next);
      log.info('dev-preview: remaining port planned', { ...context(), port: next.port, applied: applied.action });
      return;
    }

    listeners.set(frame.port, { port: frame.port, ...(frame.pid !== undefined ? { pid: frame.pid } : {}) });
    const relay = await handle.services.get(PREVIEW_RELAY_SERVICE_NAME);
    const classified = classifyDetectedDevServer({ event: frame, relay });
    if (classified.kind === 'ignored') return;
    const applied = await reconcile(classified);
    log.info('dev-preview: port planned', { ...context(), port: classified.port, likelihood: classified.likelihood, applied: applied.action, ...('reason' in applied ? { reason: applied.reason } : {}) });
  }

  return {
    onFrame(frame) {
      // NOTE: deliberately NOT cancelling the pending retry here. A frame
      // that actually reconciles supersedes it anyway — `armDeferredRetry`
      // cancels before re-arming, and an acquired lock cancels outright — so
      // a cancel here would be redundant for those, and WRONG for the frames
      // that reconcile nothing: a `port_closed` for an unrelated port, or an
      // `ignored` classification, would throw away a legitimate pending retry
      // and reintroduce exactly the dropped-frame bug this exists to fix.
      // The epoch is captured at ARRIVAL, not at apply time: that is what
      // makes a frame belong to the connection it came from.
      const frameEpoch = epoch;
      const next = chain.then(() => handle_(frame, frameEpoch)).catch((error: unknown) => {
        log.error('dev-preview: frame failed', error instanceof Error ? error : new Error(String(error)), { ...context(), frame: frame.type });
      });
      chain = next;
      return next;
    },
    listeners: () => (snapshotKnown ? [...listeners.values()] : null),
    invalidateSnapshot() {
      snapshotKnown = false;
      epoch += 1;
      // The connection this retry belonged to is gone. The next one opens
      // with a `port_list`, which reconciles from a real snapshot; retrying
      // against a dead connection's premise would only refuse.
      cancelDeferredRetry();
    },
  };
}
