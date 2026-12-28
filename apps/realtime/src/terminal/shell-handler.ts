import { randomUUID } from 'node:crypto';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import type { TerminalSessionMap, TerminalSession, TerminalViewer } from './terminal-session-map';
import { DETACHED_IDLE_MS, appendScrollback, broadcastOutput, broadcastClosed, broadcastApproval } from './terminal-session-map';
import { localLaunch, type OpenLocalShellFn } from './local-pty-shell';
import type { OpenPtyShellArgs, PtyShell } from './sprites-shell';
import type { SpriteInstanceLike } from '@pagespace/lib/services/sandbox/sandbox-client/sprites';
import type { IdleTerminalStretch } from '@pagespace/lib/services/sandbox/activity/idle-terminal';
import type { TaskHoldController } from '@pagespace/lib/services/sandbox/sandbox-client/sprite-tasks';
import type { SandboxBillingDeps } from '@pagespace/lib/services/sandbox/tool-runners';
import { inProcessWindowClaimLock, type WindowClaimLock, type WindowClaimLockResult } from './window-claim-lock';

type ClaimResult = { ok: true } | { ok: false; message?: string };
import { computeRefusalMessage, computeRefusalOf, sameCharge, type ComputeCharge } from '@pagespace/lib/billing/compute-charge';
import { parseShellConnectPayload } from './validation';
import { clampShellDimensions, type ShellConnectPayload, type TerminalOpener } from '@pagespace/lib/agent-workspaces/shells-contract';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { MACHINE_FUNDING_MESSAGES, isMachineFundingRefusal } from '@pagespace/lib/billing/machine-funding';
import { scrollbackLines, capTailBytes } from '@pagespace/lib/services/agent-workspaces/shell-scrollback';

/**
 * Realtime PTY bridge for a named shell inside its agent session's ONE shared
 * sandbox — the re-keyed successor to `agent-terminal-handler.ts`. The whole
 * `{machineId, projectName?, branchName?, name}` address collapses to
 * **`{shellId}`**: the bridge resolves shell row → session → sandbox, so no
 * compound tuple or scope discriminant exists anywhere on this path. One
 * connect/input/resize/disconnect life-cycle, keyed by the shellId-derived
 * `sessionKey`, launching the shell's `AGENT_LAUNCH_SPECS` command (or a
 * per-shell `command` override) inside the session's sandbox at `SANDBOX_ROOT`
 * (`/workspace`) — a session's filesystem has no scope-derived checkout to land
 * in, so every shell starts at the same root. That root is also
 * `SESSION_STORAGE_MEASURE_PATH`, so bytes a shell writes here ARE billed;
 * this used to read `$HOME`, which combined with that module's "caches under
 * $HOME go uncounted" to imply the opposite.
 *
 * Continuity across a realtime-process restart is by EXACT session id, never by
 * guesswork: a session's one Sprite hosts every shell in it, so "any tty
 * session" could just as easily be a sibling shell's. Each freshly created
 * session announces its own id on its own socket (`session_info` — see
 * `readSessionInfoId`), the shell reports it via `onSessionId`, and this bridge
 * persists it to `agent_workspace_shells.spriteExecId` (via
 * `persistSpriteExecId`). The sandbox resolution hands that id back on the
 * next COLD connect, so THIS specific session is reattached — and if it is gone
 * (exec sessions do not survive a pause), the shell creates a fresh one and
 * persists the new authoritative id in its place.
 *
 * A restart is the only time that costs anything, though: while this process is
 * up, the session stays in `sessionMap` for the whole 30-min detached grace, so
 * a tab-back is served by `planConnect`'s reattach path — the access check, the
 * in-memory lookup, and `shell:ready` with the buffered scrollback. No sandbox
 * is resolved, no Sprite is woken and no audit row is written, because
 * `checkAuth` hands the sprite half back as an UNCALLED `resolveSandbox` thunk
 * (see `shell-access.ts`) that only the cold path invokes.
 *
 * `billing` meters this PTY session's active-runtime cost against the session's
 * payer — the agent page's drive owner, or the session owner for a
 * global-assistant session — the same hold/gate/settle seam the predecessor
 * used. Omitted -> unmetered (no hold, no settle).
 *
 * A session is MULTI-VIEWER (issue #2093): attach JOINS a live session rather
 * than taking it over, output is fanned out to every attached viewer (each
 * tagged with its own connectionId), and every attached authorized viewer may
 * type — write access is deliberately tmux-style free-for-all, with no
 * driver/write-lock. Billing is per-session wall-clock, never per viewer.
 */

/**
 * The Sprite and launch metadata a FRESH PTY needs. Produced lazily, by
 * `ShellCheckAuthResult.resolveSandbox`, and therefore ONLY on the cold
 * (create) path — reattaching to a live in-memory session never resolves it.
 */
export type ShellSandboxResult =
  | (ShellSandboxCommon & {
      /** A cloud shell (absent on every result that predates local terminals). */
      backend?: 'sprite';
      sprite: SpriteInstanceLike;
      /** The Sprite exec-session id this shell was last known to run under, if any. */
      spriteExecId: string | null;
    })
  | (ShellSandboxCommon & {
      /**
       * A shell on a LOCAL environment — the owner's own machine (M2). Opened
       * through the web instance holding the machine's bridge socket
       * (`openLocalShell`); no Sprite, no billing window, no task hold.
       */
      backend: 'local';
      envId: string;
    })
  | { ok: false; reason: string; sandboxId?: string };

/** What every successful sandbox resolution carries, whatever runs the shell. */
type ShellSandboxCommon = {
  ok: true;
  shellId: string;
  /** The owning workspace id (`agent_workspaces.id`) — no conversation involved, a shell is a PTY, not a chat thread. */
  workspaceId: string;
  sandboxId: string;
  /** The working directory for a FRESH session — always `SANDBOX_ROOT` (`/workspace`) on a Sprite; the policy's primary root on a local machine. */
  cwd: string;
  /** The agentType's resolved launch command — the literal sentinel `'shell'` when unresolved to an actual shell binary yet (see `resolveShellCommand`). */
  command: string;
  args: string[];
  /** A per-shell program override, or null to use `command`/`args` as-is. */
  commandOverride: string | null;
  /**
   * Releases the concurrency slot this resolution reserved for the PTY it is
   * about to start. Present ONLY here, on the success result, because this
   * is the only path that reserves one — a reattach starts no PTY, takes no
   * slot, and so has nothing to release.
   */
  releaseSlot: () => void;
};

/**
 * The CHEAP half of a connect: a DB-only authorization verdict plus the session
 * key, which derives from the shellId alone. Nothing here has touched — let
 * alone woken — a Sprite, and nothing here has reserved a concurrency slot.
 * That is what lets `onConnect` look up a live in-memory session and reattach
 * to it before any sandbox work happens at all, and what lets the 60s re-auth
 * tick re-check a LIVE session's authorization without competing with that very
 * session for its own slot.
 */
export type ShellCheckAuthResult =
  | {
      ok: true;
      sessionKey: string;
      /**
       * What the session's runtime charges — metering attribution, present regardless of whether
       * `billing` is wired. An org drive's session charges the org pool (WAL-9), never a person.
       */
      charge: ComputeCharge;
      /** The session's owner: the payer's no-drive fallback, re-resolved from at each heartbeat settle. */
      ownerId: string;
      /** The person connecting, who runs the compute: an org charge is recorded under and capped against them (WAL-2). */
      actorId: string;
      /** Billing attribution scope: the session's drive, or null (owner-attributed) for a global-assistant session. */
      driveId: string | null;
      /**
       * Reserve the concurrency slot and resolve the Sprite for a FRESH PTY —
       * called ONLY on the create path. Owns the slot's release on its OWN
       * failure paths: a denial releases it (and logs) before returning
       * `ok: false`, and a rejection releases it before propagating. On success
       * the slot stays reserved and the caller owns it via the returned
       * `releaseSlot`.
       */
      resolveSandbox: () => Promise<ShellSandboxResult>;
    }
  | { ok: false; reason: string };

export type ShellCheckAuthFn = (args: { actor: AccessActor; shellId: string }) => Promise<ShellCheckAuthResult>;

/** An authorized connect — the `ok` arm of a check-auth result. */
export type ShellAccessGranted = Extract<ShellCheckAuthResult, { ok: true }>;

/**
 * The three ways a connect can go, once the access verdict and the live-session
 * lookup are both in hand. Each arm carries exactly the (already-narrowed) data
 * its branch of the handler needs, so the shell executes the plan without
 * re-deriving or re-checking any part of the decision.
 */
export type ConnectPlan =
  | { kind: 'deny'; reason: string }
  | { kind: 'reattach'; access: ShellAccessGranted; session: TerminalSession }
  | { kind: 'create'; access: ShellAccessGranted };

/**
 * Pure: decide the connect path from the (cheap, DB-only) access verdict and
 * whether a live in-memory session already exists for this session key.
 *
 * A denied verdict ALWAYS denies — the presence of a live session must never
 * shortcut authorization, or a user who just lost access could tab back into a
 * PTY that outlived their permission. An allowed verdict reattaches to a live
 * session when there is one (the fast path: no slot, no sprite resolution, no
 * wake exec, no audit write — docs.sprites.dev/concepts/lifecycle puts even a
 * warm wake at 100-500ms, and this skips it entirely), and otherwise creates a
 * fresh one.
 */
export function planConnect({
  accessResult,
  existingSession,
}: {
  accessResult: ShellCheckAuthResult;
  existingSession: TerminalSession | undefined;
}): ConnectPlan {
  if (!accessResult.ok) return { kind: 'deny', reason: accessResult.reason };
  if (existingSession !== undefined) return { kind: 'reattach', access: accessResult, session: existingSession };
  return { kind: 'create', access: accessResult };
}

export type OpenShellFn = (args: OpenPtyShellArgs) => PtyShell;

export type SocketLike = {
  id: string;
  data: { user?: { id: string }; actor?: AccessActor };
  emit(event: string, payload?: unknown): void;
};

/** The args `persistColdTail` writes on teardown — see `planColdTailPersist`. */
export type PersistColdTailArgs = {
  shellId: string;
  tail: string;
  hasOutput: boolean;
  endedAt: Date;
  /** Who opened the terminal this tail came from; LOCAL terminals only. */
  openedBy?: TerminalOpener;
};

export type PersistColdTailFn = (args: PersistColdTailArgs) => Promise<void>;

/**
 * The teardown-time deps every session-ending helper needs, bundled into one
 * object rather than a growing list of leading positionals. Both are optional
 * -> the corresponding effect is skipped.
 */
export type SessionEndDeps = {
  billing?: SandboxBillingDeps;
  persistColdTail?: PersistColdTailFn;
  /** Records time a terminal was open with its clock stopped, for the daily usage report. Absent: not recorded. */
  recordIdleTerminal?: (stretch: IdleTerminalStretch) => Promise<void>;
};

/**
 * Pure: what to persist for this session's scrollback on teardown, or
 * `undefined` when there is no row to persist onto (a session that somehow
 * never carried a `shellId`). Keeping this decision — and the byte-cap
 * composition — OUT of the effectful funnel is what makes it unit-testable
 * without a fake store: same shared core `shell-io.ts`'s live answer uses
 * (`shell-scrollback.ts`), applied to the WHOLE ring rather than a
 * reader-chosen line count, since a cold read has no `limit` to honor yet.
 */
export function planColdTailPersist(
  session: Pick<TerminalSession, 'shellId' | 'scrollback' | 'hasOutput' | 'openedBy'>,
  endedAt: Date,
): PersistColdTailArgs | undefined {
  if (!session.shellId) return undefined;
  return {
    shellId: session.shellId,
    tail: capTailBytes(scrollbackLines(session.scrollback)),
    hasOutput: session.hasOutput,
    endedAt,
    ...(session.openedBy !== undefined && { openedBy: session.openedBy }),
  };
}

const RECORD_OPENER_RETRIES = 3;
const RECORD_OPENER_RETRY_MS = 5_000;

/**
 * Everything STARTING a PTY needs — and nothing about who asked for it.
 *
 * Socket-free on purpose: the same cold-create sequence (reserve a slot, gate
 * billing, verify liveness, open the shell, arm the hold/settle/re-auth
 * heartbeats) serves a viewer's `shell:connect` and a HEADLESS start driven by
 * agent IO over signed HTTP (`shell-io.ts`). The two differ only in who watches
 * the result, which is `EnsureShellSessionRequest`'s business — everything
 * deciding what a session COSTS and how it is collected lives here, in one
 * place, so the callers cannot drift apart on slot accounting, metering or
 * reaping.
 */
export type ShellSessionDeps = {
  sessionMap: TerminalSessionMap;
  openShell: OpenShellFn;
  /**
   * Opens a terminal on a LOCAL environment (M2) through the web instance that
   * holds the machine's socket. Omitted ⇒ local shells fail to open, said
   * plainly — never silently routed to a Sprite.
   */
  openLocalShell?: OpenLocalShellFn;
  checkAuth: ShellCheckAuthFn;
  /** Best-effort: persists the Sprite session id this shell is now known to run under (to `agent_workspace_shells`), so a later reconnect — even after a realtime-process restart — reattaches to THIS session rather than creating a duplicate. */
  persistSpriteExecId: (args: { shellId: string; spriteExecId: string }) => Promise<void>;
  /** Metering seam — see module doc. Omitted -> unmetered. */
  billing?: SandboxBillingDeps;
  /**
   * The lock billing-window claims run under (re-review P2-1). Production passes the cross-process
   * Postgres advisory lock (`pgWindowClaimLock`); omitted -> the in-process per-session chain.
   */
  windowClaimLock?: WindowClaimLock;
  /**
   * Best-effort: persists a bounded tail of this session's scrollback on
   * teardown (issue #2205), so a `read_shell` after the PTY has died can still
   * answer with its final output rather than nothing. Called from the ONE
   * teardown funnel (`endShellSession`) every teardown path goes through — a
   * failed write must never block cleanup, exactly like billing. Omitted -> no
   * cold tail is ever persisted.
   */
  persistColdTail?: PersistColdTailFn;
  /** Records time a terminal was open with its clock stopped, for the daily usage report. Absent: not recorded. */
  recordIdleTerminal?: (stretch: IdleTerminalStretch) => Promise<void>;
  /** Best-effort: records who opened a LOCAL terminal, the moment it opens. The live session decides until it ends. */
  persistOpened?: (args: { shellId: string; openedBy: TerminalOpener; openedAt: Date }) => Promise<void>;
  /**
   * Sprites Tasks API hold seam. Called once per COLD create with the resolved
   * Sprite; the controller it returns keeps a self-expiring platform task hold
   * alive while work is in progress (viewer attached OR agent output flowing)
   * and releases it when idle, so a sprite can't cold-pause an agent mid-run —
   * and CAN pause the moment the agent goes quiet. Omitted -> no holds.
   */
  createTaskHold?: (args: { sprite: SpriteInstanceLike; sessionKey: string }) => TaskHoldController;
};

/** The session deps plus the ONE socket this handler set serves. */
export type ShellHandlerDeps = ShellSessionDeps & {
  socket: SocketLike;
};

export type ShellHandlers = {
  onConnect(payload: unknown): Promise<void>;
  onInput(payload: unknown): void;
  onResize(payload: unknown): void;
  /** No payload (or no `connectionId` on it) — the real socket disconnected — tears down every connection this socket had open. A payload WITH `connectionId` closes just that one pane, leaving the socket's other connections live. */
  onDisconnect(payload?: unknown): void;
};

/** Extracts the caller-supplied per-pane connection id from an input/resize/disconnect payload, if any — falls back to the socket's own id (this connection's ONLY shell session) for callers that multiplex nothing. */
function readConnectionId(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== 'object') return undefined;
  const value = (payload as { connectionId?: unknown }).connectionId;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Per-message stdin cap, in BYTES — measured with `Buffer.byteLength`, not
 * `String.length`. The two differ by up to 4x on multi-byte input (emoji, CJK),
 * and the HTTP session-input path already measured bytes, so a UTF-16-unit check
 * here meant the same payload could pass one path and fail the other.
 */
export const MAX_INPUT_BYTES = 4096;

/**
 * How often a live metered session settles its accrued active window mid-flight.
 * Sessions live in an in-memory map, so a realtime restart (every deploy) used to
 * silently lose the WHOLE session's billing; heartbeat settling bounds that loss
 * to one interval. Kept under the credit hold's TTL (15 min) so the window's
 * reservation never expires while its session is still accruing.
 */
export const SETTLE_HEARTBEAT_MS = 10 * 60 * 1000;

/**
 * Resolve WHAT to actually exec for a fresh session: a per-shell `command`
 * override (an arbitrary program string, possibly with shell metacharacters)
 * is wrapped `$SHELL -c '<override>'` rather than naively splitting on
 * whitespace; the `'shell'` sentinel (see `shell-types.ts`) resolves to the
 * actual interactive shell binary; any other agentType's resolved command/args
 * pass through unchanged.
 */
export function resolveShellCommand({
  command,
  args,
  commandOverride,
  // The interactive shell binary, injected like everything else this function
  // needs (review finding). It read `process.env.SHELL` directly, which made
  // the one impure line in a file whose three sibling resolvers are labelled
  // `Pure:` — and made "what does this resolve to" a question about the
  // process rather than about the arguments. The default keeps every call site
  // that does not care unchanged, and the ambient read now happens once, at
  // the boundary that already knows about the environment.
  shell = process.env.SHELL || 'bash',
}: {
  command: string;
  args: string[];
  commandOverride: string | null;
  shell?: string;
}): { command: string; args: string[] } {
  if (commandOverride) return { command: shell, args: ['-c', commandOverride] };
  if (command === 'shell') return { command: shell, args: [] };
  return { command, args };
}

/**
 * Ends a metered session: settles the tail of its active window (wall-clock from
 * `connectedAt` — the connect time, or the last heartbeat rebase — to now)
 * BEFORE removing it from the map, so a near-simultaneous reconnect can never
 * observe a stale, already-billed session. Settle keys on the payer + window
 * start; `holdId` is optional (mirrors tool-runners — a gate that placed no
 * hold still had a real, billable window). Best-effort and fire-and-forget — a
 * billing failure must never block session cleanup.
 */
function endShellSession(
  deps: SessionEndDeps,
  sessionMap: TerminalSessionMap,
  session: TerminalSession,
  sessionKey: string,
): void {
  // Defensive: only evict the key if THIS session is still the one under it, so a
  // teardown can never delete a DIFFERENT session that now holds the key and
  // orphan its running PTY. Per-key create serialization (see onConnect) already
  // guarantees one session per key at a time, so today `getByKey` is always this
  // session or already-absent; this guard just keeps that invariant from being a
  // silent precondition of correctness here.
  if (sessionMap.getByKey(sessionKey) === session) {
    sessionMap.deleteByKey(sessionKey);
  }
  // This is the one funnel every teardown path goes through, so it owns clearing
  // ALL of the session's timers — a caller that forgets one can't leak a firing
  // interval against a dead session.
  if (session.reAuthInterval !== undefined) {
    clearInterval(session.reAuthInterval);
    session.reAuthInterval = undefined;
  }
  if (session.settleInterval !== undefined) {
    clearInterval(session.settleInterval);
    session.settleInterval = undefined;
  }
  if (session.idleTimer !== undefined) {
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }
  if (session.holdInterval !== undefined) {
    clearInterval(session.holdInterval);
    session.holdInterval = undefined;
  }
  // Session over: delete the platform task hold so the sprite can pause.
  // Best-effort (end() never throws) — and even a lost delete self-expires,
  // because every hold this seam creates carries a short expiry.
  if (session.taskHold !== undefined) {
    session.taskHold.end();
    session.taskHold = undefined;
  }
  if (session.idle) noteIdleTime(deps, session);
  if (deps.billing && session.charge && session.connectedAt !== undefined) {
    const activeSeconds = Math.max(0, (Date.now() - session.connectedAt) / 1000);
    // Fire-and-forget by necessity: teardown has no next tick to retry on, so this
    // is the last chance to bill the tail and there is nothing to keep open. The
    // outcome is still READ rather than dropped — a settle that resolved without
    // persisting is spend nothing downstream can recover (the backfill cron reads
    // `ai_usage_logs`), and that deserves to be said in the log at the one moment
    // anyone could act on it.
    void deps.billing
      .trackUsage({
        charge: session.charge,
        holdId: session.holdId,
        activeSeconds,
        driveId: session.driveId,
        workspaceId: session.workspaceId,
      })
      .then((settle) => {
        if (!settle.persisted) {
          loggers.realtime.error(
            'Shell session final settle did not persist a usage row — this window is unbilled and unrecoverable',
            new Error('shell final settle was not persisted'),
            { sessionKey, activeSeconds },
          );
        }
      })
      .catch((error) => {
        loggers.realtime.error('Shell session billing settle failed', error instanceof Error ? error : new Error(String(error)), {
          sessionKey,
        });
      });
  }
  // Best-effort, fire-and-forget — exactly like the billing settle above: a
  // failed cold-tail write must never block session cleanup. This is the ONE
  // funnel every teardown path goes through, so it is the only site that needs
  // to call this at all.
  const coldTail = planColdTailPersist(session, new Date());
  if (deps.persistColdTail && coldTail) {
    void deps.persistColdTail(coldTail).catch((error) => {
      loggers.realtime.error('Failed to persist shell cold tail', error instanceof Error ? error : new Error(String(error)), {
        sessionKey,
      });
    });
  }
}

/**
 * Forced teardown of a live session (failed re-auth, payer insolvent at a
 * heartbeat): release the concurrency slot, kill the PTY, settle + remove the
 * session (endShellSession clears all timers), and notify the viewer.
 *
 * `'forced-teardown'`: this is the PLATFORM ending a session on the user's
 * behalf (revoked access, or an insolvent payer) — never a click. It still
 * needs a genuine, permanent termination, so it maps to the same `TeardownPlan`
 * an explicit kill would, but the trigger name says plainly who actually
 * decided this — an incident review reading this trigger off a log line should
 * not conclude the user did it.
 */
function teardownShellSession(
  deps: SessionEndDeps,
  sessionMap: TerminalSessionMap,
  session: TerminalSession,
  sessionKey: string,
  exitCode: number,
): void {
  session.releaseSlot();
  session.command.kill('forced-teardown');
  endShellSession(deps, sessionMap, session, sessionKey);
  broadcastClosed(session, exitCode);
  // Nothing may emit to those panes again. `deleteByKey` (inside
  // endShellSession) already dropped every binding; clearing the registry
  // closes the other half.
  session.viewers.clear();
}

/**
 * One viewer leaves a live session — a pane closed, its socket dropped, or the
 * 60s re-auth tick evicted it. Removes that viewer's registry entry and socket
 * binding; the OTHER viewers keep streaming, untouched.
 *
 * The detach transition — quiet the shell's watchdog, re-evaluate the platform
 * task hold, arm the 30-min idle reap — fires only when the LAST viewer
 * leaves: a session with anyone still watching is simply not detached.
 *
 * Module-level (not a closure inside `buildShellHandlers`) because two
 * different scopes need it: a pane's own socket handler on disconnect, and the
 * session's re-auth interval evicting a viewer who attached on a DIFFERENT
 * socket. The eviction leaves that other socket's `activeConnectionIds` entry
 * stale, which is harmless for the PTY: `onInput`/`onResize` also require the
 * `bySocket` binding this removes, so a revoked viewer's keystrokes no-op, and
 * their eventual disconnect finds no session and cleans the set. One residue
 * remains: a later connect on that same socket REUSING the evicted
 * connectionId hits the "already in use" guard until the pane disconnects —
 * the real client never does this (a fresh UUID per mount, and a dead pane
 * refuses to re-bind).
 */
function removeViewer(
  deps: SessionEndDeps,
  sessionMap: TerminalSessionMap,
  session: TerminalSession,
  viewerKey: string,
): void {
  const viewer = session.viewers.get(viewerKey);
  session.viewers.delete(viewerKey);
  sessionMap.detach(viewerKey);
  if (session.viewers.size > 0) return;
  // The last viewer out is who the detached re-auth tick keeps checking.
  if (viewer) session.lastViewerActor = viewer.actor;
  // No viewer is left watching this PTY: stop the shell's watchdog reconnect
  // loop (sprites-shell.ts's `planWatchdogResponse`) so an idle detached shell
  // stops waking the Sprite every ~45s for nobody. This only quiets OUR exec
  // connection — an agent still running inside the shell keeps running,
  // exactly as it already does across the 30-min idle reap below.
  session.command.setViewerAttached(false);
  // Re-evaluate the platform task hold now that the viewer is gone: with no
  // recent activity this DELETES the hold, so the sprite can pause long
  // before the 30-min reap — an agent mid-run (recent output OR a
  // just-typed prompt still awaiting its first byte) keeps it. Staleness is
  // trustworthy AT this instant (the viewer was attached until now, so the
  // socket was live and silence was real silence) — with one exception: a
  // RESUMED agent that has never emitted a byte since we picked it up. Our
  // silence says nothing about a run that was verified live at connect
  // (`resumedAtCreate`), so that one keeps its hold rather than being
  // paused on ignorance.
  session.taskHold?.tick({
    attached: false,
    lastActivityAt: latestActivityAt(session),
    activityObservable: session.hasOutput || !session.resumedAtCreate,
  });
  armIdleReap(deps, sessionMap, session);
}

/**
 * Arm (or re-arm) the reap that collects a session nobody is watching after
 * `DETACHED_IDLE_MS` of quiet — the one thing that eventually releases a
 * viewer-less PTY's concurrency slot and settles its billing.
 *
 * Three callers, all meaning "this session has no viewer right now":
 *
 *   - the last viewer leaving (`removeViewer`, above) — the original;
 *   - a HEADLESS create (`ensureShellSession`), which installs a session with
 *     zero viewers and so never reaches that transition at all. Without an arm
 *     here its PTY, slot and billing heartbeat would run for the life of the
 *     process;
 *   - agent input into a viewer-less session (`shell-io.ts`), which RE-arms:
 *     an agent driving a headless shell is activity, and reaping mid-command
 *     thirty minutes after it started would kill work in progress.
 *
 * Idempotent by construction — any pending timer is cleared first, so a re-arm
 * moves the deadline rather than stacking a second reap onto the same session.
 */
export function armIdleReap(
  deps: SessionEndDeps,
  sessionMap: TerminalSessionMap,
  session: TerminalSession,
): void {
  const { sessionKey } = session;
  if (session.idleTimer !== undefined) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    session.releaseSlot();
    // 'idle-reap': ending the session server-side is this timer's whole
    // point — the exec socket is almost always already dead by now (no
    // viewer means no reconnect since the detach above), so the REST
    // session-kill (not a local WS signal that would silently no-op) is
    // what actually reaches it.
    session.command.kill('idle-reap');
    // Clears all of the session's timers (re-auth, settle heartbeat, idle).
    endShellSession(deps, sessionMap, session, sessionKey);
    loggers.realtime.info('Shell session reaped (idle)', { sessionKey, sandboxId: session.sandboxId });
  }, DETACHED_IDLE_MS);
}

/**
 * End a live session because its SHELL was closed (the web tier dropped the
 * row) — `SHELL_BRIDGE_ROUTES.close`. The same teardown the idle reap runs,
 * minus the wait: hang the PTY up, tell anyone still watching that it ended,
 * and take it out of the map so nothing reattaches to it.
 */
export function closeShellSession(
  deps: SessionEndDeps,
  sessionMap: TerminalSessionMap,
  session: TerminalSession,
): void {
  const { sessionKey } = session;
  session.releaseSlot();
  session.command.kill('forced-teardown');
  broadcastApproval(session, null);
  broadcastClosed(session, 0);
  endShellSession(deps, sessionMap, session, sessionKey);
  loggers.realtime.info('Shell session closed (shell removed)', { sessionKey, sandboxId: session.sandboxId });
}

/**
 * Kick ONE viewer off a live session — the re-auth tick's move when that
 * viewer's access was revoked while the PTY keeps running for everyone else.
 * Notify-then-remove, as one operation, so no future eviction site can remove
 * a viewer and forget to tell their pane why output just stopped.
 *
 * The notification is `shell:error` with a reason, NOT `shell:closed`: closed
 * means "the process exited", and for an eviction that is false — the agent is
 * still running and other panes still show it live. The client treats both the
 * same way mechanically (pane goes dead, editing lock released), so the only
 * difference is that the user reads the truth ("access revoked") instead of a
 * phantom crash ("exited with code -2") for a process that did not exit.
 */
function evictViewer(
  deps: SessionEndDeps,
  sessionMap: TerminalSessionMap,
  session: TerminalSession,
  viewerKey: string,
  viewer: TerminalViewer,
  reason: string,
): void {
  viewer.emitError(reason);
  removeViewer(deps, sessionMap, session, viewerKey);
}

/**
 * Re-resolve the session's payer and adopt it when it differs from the charge the window just
 * settled on (a drive moved into or out of an org, or changed hands). Adopts nothing when the
 * session has no owner to resolve from, the drive cannot be resolved, or the read fails: a
 * transient billing read must never end a live PTY, so the session keeps the charge it has and
 * the next heartbeat looks again.
 */
async function rechargeAfterDrift(billing: SandboxBillingDeps, session: TerminalSession, sessionKey: string): Promise<void> {
  const { ownerId, actorId } = session;
  if (!session.charge || !ownerId || !actorId) return;
  try {
    const next = await billing.resolveCharge({ driveId: session.driveId ?? null, ownerId, actorId });
    if (next === null || sameCharge(session.charge, next)) return;
    loggers.realtime.warn('Shell session payer changed mid-session: the next window is held and settled on the new payer', {
      sessionKey,
      from: session.charge.kind,
      to: next.kind,
    });
    session.charge = next;
  } catch (error) {
    loggers.realtime.error('Shell session payer re-resolve failed; keeping the current payer', error instanceof Error ? error : new Error(String(error)), {
      sessionKey,
    });
  }
}

/**
 * Heartbeat settle for a live metered session: settles the window accrued since
 * `connectedAt` against the current hold, rebases the window start to now, and
 * places a fresh hold for the next interval. The rebase happens SYNCHRONOUSLY
 * before any await so a teardown racing this settle only ever bills the
 * (near-zero) tail, never the same window twice. If the settle FAILS, the
 * rebase is rolled back and the hold kept, so the next heartbeat (or the
 * end-of-session settle) retries the whole window instead of silently losing
 * it — and no fresh hold is stacked on top of the still-live one. No fresh
 * hold is placed if the session ended while the settle was in flight — there
 * would be nobody left to settle or release it.
 *
 * Returns false ONLY on an explicit gate denial after a successful settle
 * (the payer genuinely can't cover the next window) — the caller tears the
 * session down. "Too many runs at once" is not that: the session goes on without
 * a hold, its clock still runs, and the next heartbeat settles the window and asks
 * again. Infra errors keep the session alive (fail-open): killing a
 * live PTY over a transient billing outage is worse than a delayed settle.
 */
export async function settleAccruedWindow(
  billing: SandboxBillingDeps,
  sessionMap: TerminalSessionMap,
  session: TerminalSession,
  sessionKey: string,
  { stopClock = () => false }: { stopClock?: () => boolean } = {},
): Promise<boolean> {
  if (!session.charge || session.connectedAt === undefined) return true;
  const charge = session.charge;
  const holdId = session.holdId;
  const windowStart = session.connectedAt;
  session.connectedAt = Date.now();
  session.holdId = undefined;
  const activeSeconds = Math.max(0, (session.connectedAt - windowStart) / 1000);
  try {
    const settle = await billing.trackUsage({
      charge,
      holdId,
      activeSeconds,
      driveId: session.driveId,
      workspaceId: session.workspaceId,
    });
    // A settle that RESOLVED WITHOUT PERSISTING is the failure this function's
    // rollback was written for but could never see: no `ai_usage_logs` row exists,
    // so nothing — not the ledger, not the backfill cron, which reads that table —
    // will ever bill this window. Take the same path as a throw, so the rebase is
    // rolled back and the window is retried at the next heartbeat.
    //
    // NOT keyed on `creditsSettled`: a persisted row whose ledger claim was
    // deferred is already owned by the backfill cron, and retrying the window for
    // it would bill the payer twice for the same seconds.
    if (!settle.persisted) {
      throw new Error('shell heartbeat settle was not persisted');
    }
    if (!settle.creditsSettled) {
      loggers.realtime.warn(
        'Shell heartbeat settle persisted but its ledger settle was deferred to the backfill cron',
        { sessionKey },
      );
    }
  } catch (error) {
    loggers.realtime.error('Shell heartbeat settle failed', error instanceof Error ? error : new Error(String(error)), {
      sessionKey,
    });
    if (sessionMap.getByKey(sessionKey) === session) {
      // Roll the rebase back so the unbilled window is retried at the next
      // heartbeat (or session end) against its original, still-live hold.
      session.connectedAt = windowStart;
      session.holdId = holdId;
    } else {
      // The session was torn down while this settle was failing: the teardown's
      // end-settle only billed the post-rebase tail (with no hold), so nothing
      // will ever retry THIS window. One compensating best-effort attempt —
      // the same fire-and-forget guarantee the end-settle itself has. If it
      // also fails, the hold expires via TTL and the window is lost.
      //
      // This is the LAST attempt anything will make on this window, so its
      // outcome is read and logged rather than dropped: a compensating settle
      // that resolves without persisting is the exact moment the window becomes
      // unrecoverable, and it must not be the one silent site in the file.
      void billing
        .trackUsage({
          charge,
          holdId,
          activeSeconds,
          driveId: session.driveId,
          workspaceId: session.workspaceId,
        })
        .then((compensating) => {
          if (!compensating.persisted) {
            loggers.realtime.error(
              'Shell compensating settle did not persist a usage row — this window is unbilled and unrecoverable',
              new Error('shell compensating settle was not persisted'),
              { sessionKey, activeSeconds },
            );
          }
        })
        .catch(() => {});
    }
    return true;
  }
  if (sessionMap.getByKey(sessionKey) !== session) return true;
  // WAL-9: who pays is re-read at every window boundary, never fixed for the session's life. The
  // window just settled went to the payer it opened under (the tail belongs to whoever owed it,
  // on the hold that payer's wallet carried); if the drive moved into or out of an org since, the
  // NEXT window opens on the new payer, and the hold is placed there below. Without this an open
  // PTY, which can stay attached indefinitely, keeps billing the old payer for the new one's
  // compute. The old hold was consumed by the settle above, so there is none to release.
  await rechargeAfterDrift(billing, session, sessionKey);
  // The shell quiesced: its exec socket is deliberately down and its Sprite is
  // free to pause (the task hold was released with it — see
  // `startTaskHoldHeartbeat`). A paused sandbox costs us nothing, so billing the
  // payer wall-clock for it would charge them for a tab, not for a sandbox — and
  // an ATTACHED session is never reaped, so that overbilling would be unbounded.
  // Stop the clock instead: the window just settled is the last billable one
  // until the socket comes back (`resumeBillingClock`).
  //
  // Set only AFTER a successful settle and only while this session is still the
  // live one — a failed settle has already rolled `connectedAt` back to the
  // window start, and clearing it here would silently discard that unbilled
  // window instead of retrying it.
  //
  // No fresh hold is placed either: a hold RESERVES the payer's credits for the
  // next window, and there is no next window until they come back.
  //
  // Skipping the gate does mean an insolvent payer's quiesced shell is not
  // torn down while it sits there — correct, since it is consuming nothing — and
  // that they are re-gated at the first heartbeat AFTER they resume rather than
  // at the instant of resume. That is the same bounded exposure any mid-window
  // insolvency already carries, not a new one: the settle cadence, not this
  // branch, is what bounds it.
  // Asked now and not before the settle: a keystroke may have brought the shell back while it ran.
  if (stopClock()) {
    session.connectedAt = undefined;
    return true;
  }
  try {
    const gate = await billing.gate({ charge: session.charge ?? charge });
    if (!gate.allowed) {
      if (computeRefusalOf(gate) !== 'concurrency_limit') return false;
      loggers.realtime.info('Shell session continues without a hold (too many runs at once); asked again at the next heartbeat', { sessionKey });
      return true;
    }
    // Re-check liveness: the session may have ended while the gate ran, and a
    // hold assigned to a dead session would leak until its TTL expiry.
    if (sessionMap.getByKey(sessionKey) !== session) {
      if (gate.holdId) void billing.releaseHold(gate.holdId).catch(() => {});
      return true;
    }
    session.holdId = gate.holdId;
  } catch (error) {
    loggers.realtime.error('Shell heartbeat re-hold failed', error instanceof Error ? error : new Error(String(error)), {
      sessionKey,
    });
  }
  return true;
}

/** How long a refused typist's input is refused without another gate read (review 5407898542 P2-3). */
export const TYPIST_REFUSAL_MEMO_MS = 10_000;

/**
 * WAL-2 (fe9db1nm review P1; review 5407898542 P2-3): compute is charged to, and capped against,
 * THE PERSON WHO CAUSES IT — in a shared PTY, THE TYPIST. Any member of the drive may attach to a
 * live PTY, and watching moves nothing; the window moves when someone OTHER than its actor sends
 * input (a keystroke over the socket, `onInput`, or a web-tier send on their behalf, shell-io):
 *   1. the typist's OWN charge is gated first; a refusal (their cap reached, the pool empty or
 *      paused) refuses the input and changes nothing — so a member at their cap cannot run compute
 *      in ANY session, their own or a drive-mate's;
 *   2. the window so far is settled to its actor (`settleAccruedWindow`);
 *   3. the next window is held on, and recorded under, the typist.
 * So a window is CUT at every change of typist and each segment is charged wholly to the one
 * person typing in it — never split, never estimated by keystroke counts. Time between keystrokes
 * (a command running) belongs to whoever typed last: the command's author.
 * If the settle in (2) fails, the window stays with its actor (rolled back for the next heartbeat),
 * the typist's hold is released and their input is refused (recoverable): a transient billing
 * outage never ends a live PTY, and never runs one person's input on another's window.
 * Claims on one session are SERIALIZED (`lock`; production passes the cross-process Postgres
 * advisory lock, `pgWindowClaimLock`), so two typists racing each other become two segments in
 * turn — never two holds on one window (re-review P2-1). A billing READ failure refuses the input: an
 * unanswerable cap is not a pass. Inert for an unmetered session or the window's own actor.
 */
export async function claimBillingWindow(
  billing: SandboxBillingDeps,
  sessionMap: TerminalSessionMap,
  session: TerminalSession,
  actorId: string,
  lock: WindowClaimLock = inProcessWindowClaimLock,
): Promise<{ ok: true } | { ok: false; message?: string }> {
  if (!session.charge || !session.ownerId || session.actorId === actorId) return { ok: true };
  // Re-entrant claims on ONE session run one at a time (re-review P2-1): read-window → settle →
  // hold → write-window under the session's lock, so a second typist sees the first's window.
  let locked: WindowClaimLockResult<ClaimResult>;
  try {
    locked = await lock(session.sessionKey, () => claimBillingWindowLocked(billing, sessionMap, session, actorId));
  } catch (error) {
    loggers.realtime.error('Shell billing window claim failed', error instanceof Error ? error : new Error(String(error)), {
      sessionKey: session.sessionKey,
    });
    return { ok: false, message: CLAIM_RETRY_MESSAGE };
  }
  return locked.acquired ? locked.result : { ok: false, message: CLAIM_RETRY_MESSAGE };
}

/** Said when the session's drive cannot be resolved, so there is no one to bill: the input was NOT sent. */
const PAYER_UNRESOLVED_MESSAGE = "This terminal's drive could not be found, so there is no one to bill and your input was not sent.";

/** Said when a claim could not run (lock not taken, settle failed): the input was NOT sent. */
const CLAIM_RETRY_MESSAGE = 'Billing for this terminal is briefly busy, so your input was not sent. Try again.';

async function claimBillingWindowLocked(
  billing: SandboxBillingDeps,
  sessionMap: TerminalSessionMap,
  session: TerminalSession,
  actorId: string,
): Promise<{ ok: true } | { ok: false; message?: string }> {
  const sessionKey = session.sessionKey;
  // Asked again under the lock: a claim that ran while this one waited may have ended the
  // session, or already moved the window to this very actor (their other connection).
  if (sessionMap.getByKey(sessionKey) !== session) return { ok: false };
  if (!session.charge || !session.ownerId || session.actorId === actorId) return { ok: true };
  let next: ComputeCharge;
  let held: Awaited<ReturnType<SandboxBillingDeps['gate']>>;
  try {
    const resolved = await billing.resolveCharge({ driveId: session.driveId ?? null, ownerId: session.ownerId, actorId });
    // WAL-9: a session whose drive cannot be resolved has no payer — the joining actor's input
    // is not sent, and nobody (least of all the session's owner) is billed for it.
    if (resolved === null) return { ok: false, message: PAYER_UNRESOLVED_MESSAGE };
    next = resolved;
    held = await billing.gate({ charge: next });
  } catch (error) {
    loggers.realtime.error('Shell billing window could not be claimed for a joining actor', error instanceof Error ? error : new Error(String(error)), {
      sessionKey,
    });
    return { ok: false };
  }
  if (!held.allowed) {
    const message = computeRefusalMessage(held);
    return { ok: false, ...(message !== undefined ? { message } : {}) };
  }
  const release = () => {
    if (held.holdId) void billing.releaseHold(held.holdId).catch(() => {});
  };
  if (session.connectedAt !== undefined) {
    await settleAccruedWindow(billing, sessionMap, session, sessionKey, { stopClock: () => true });
    // A failed settle rolled the window back onto its actor; keep it there, and do NOT pass
    // this typist's input — it would run on someone else's window (re-review P2-1).
    if (session.connectedAt !== undefined) {
      release();
      return { ok: false, message: CLAIM_RETRY_MESSAGE };
    }
  }
  if (sessionMap.getByKey(sessionKey) !== session) {
    release();
    return { ok: false };
  }
  session.charge = next;
  session.actorId = actorId;
  session.holdId = held.holdId;
  session.connectedAt = Date.now();
  if (session.idle) session.idle.to ??= session.connectedAt;
  return { ok: true };
}

/**
 * Restart the billing clock a quiesced window stopped (`settleAccruedWindow`'s
 * `stopClock`). Called at the very instant the shell resumes — a keystroke, or a
 * viewer returning — NOT left to the next heartbeat: that is `SETTLE_HEARTBEAT_MS`
 * (ten minutes) away, and a session that resumed nine minutes before its next
 * tick would have those nine minutes billed as free.
 *
 * Idempotent, and inert for an unmetered session (no `charge`) or one whose
 * clock is already running — `connectedAt` is only ever `undefined` here because
 * a quiesce stopped it.
 */
export function resumeBillingClock(session: TerminalSession): boolean {
  if (!session.charge) return false;
  if (session.connectedAt !== undefined) return false;
  session.connectedAt = Date.now();
  if (session.idle) session.idle.to ??= session.connectedAt;
  return true;
}

/**
 * Review #2761 (P3-1): a window restarted at resume is RE-GATED at once — a fresh hold on the
 * payer's charge — rather than running unheld until the next heartbeat (up to SETTLE_HEARTBEAT_MS).
 * A payer that can no longer pay (an org that lapsed while the shell sat quiesced, an empty pool, a
 * member at their cap) is torn down here, exactly as the heartbeat would, so nothing runs on a
 * refused payer. Refused only for too many runs at once, the session goes on without a hold and the
 * heartbeat asks again. Inert without billing, for an unmetered session, or while a hold is already held.
 * A billing READ failure keeps the session (the heartbeat re-gates it), as the heartbeat does.
 */
export async function regateResumedWindow(
  deps: SessionEndDeps,
  sessionMap: TerminalSessionMap,
  session: TerminalSession,
  sessionKey: string,
  endSession: () => void = () => teardownShellSession(deps, sessionMap, session, sessionKey, -2),
): Promise<void> {
  const billing = deps.billing;
  if (!billing || !session.charge || session.holdId !== undefined) return;
  try {
    const gate = await billing.gate({ charge: session.charge });
    if (sessionMap.getByKey(sessionKey) !== session) {
      if (gate.allowed && gate.holdId) void billing.releaseHold(gate.holdId).catch(() => {});
      return;
    }
    if (!gate.allowed) {
      if (computeRefusalOf(gate) === 'concurrency_limit') return;
      loggers.realtime.info('Shell session ended (payer refused at resume)', { sessionKey, sandboxId: session.sandboxId });
      endSession();
      return;
    }
    session.holdId = gate.holdId;
  } catch (error) {
    loggers.realtime.error('Shell resume re-hold failed', error instanceof Error ? error : new Error(String(error)), { sessionKey });
  }
}

/**
 * Arms the heartbeat for a metered session (see SETTLE_HEARTBEAT_MS). A
 * module-level factory rather than a closure inside onConnect so the
 * long-lived interval callback captures only what it needs — not the whole
 * connect scope (auth result, Sprite handle, session-list snapshots).
 *
 * Each tick re-reads whether the shell is QUIESCED, so the same beat that bills
 * a live session's window stops an idle one's clock — and starts it again when
 * the socket comes back. Billing tracks sandbox residency, not tab-open time.
 */
function startSettleHeartbeat(
  billing: SandboxBillingDeps,
  sessionMap: TerminalSessionMap,
  session: TerminalSession,
  sessionKey: string,
  persistColdTail: PersistColdTailFn | undefined,
): ReturnType<typeof setInterval> {
  const interval = setInterval(async () => {
    if (sessionMap.getByKey(sessionKey) !== session) { clearInterval(interval); return; }
    if (session.settling) return;
    session.settling = true;
    try {
      // A backstop for the precise `resumeBillingClock` calls at the resume
      // sites: if a socket came back through some path that did not restart the
      // clock, this beat notices and restarts it rather than letting the session
      // run on free forever.
      if (!mayStopClock(session) && resumeBillingClock(session)) await regateResumedWindow({ billing, persistColdTail }, sessionMap, session, sessionKey);
      if (sessionMap.getByKey(sessionKey) !== session) return;
      const solvent = await settleAccruedWindow(billing, sessionMap, session, sessionKey, { stopClock: () => mayStopClock(session) });
      if (!solvent && sessionMap.getByKey(sessionKey) === session) {
        loggers.realtime.info('Shell session ended (payer out of credits at heartbeat)', {
          sessionKey,
          sandboxId: session.sandboxId,
        });
        teardownShellSession({ billing, persistColdTail }, sessionMap, session, sessionKey, -2);
      }
    } finally {
      session.settling = false;
    }
  }, SETTLE_HEARTBEAT_MS);
  return interval;
}

/**
 * Whether the charging clock may stand still: the shell is quiet AND we no longer ask for the machine to stay up.
 * With nobody watching, that request is kept while an agent may still be at work (`activityObservable`), so the clock
 * runs with it, until the request is let go or the session is reaped (`DETACHED_IDLE_MS`).
 */
function mayStopClock(session: TerminalSession): boolean {
  return session.command.isQuiesced() && session.taskHold?.holding !== true;
}

/**
 * Stops the clock once it may stand still, right after the stay-awake request was let go rather than at the next
 * settle, which can be ten minutes later. While it stands, the stretch is recorded for the daily usage report.
 */
async function stopIdleClock(
  deps: Pick<SessionEndDeps, 'billing' | 'recordIdleTerminal'>,
  sessionMap: TerminalSessionMap,
  session: TerminalSession,
  sessionKey: string,
): Promise<void> {
  if (!deps.billing || !session.charge || session.settling) return;
  if (session.connectedAt !== undefined && mayStopClock(session)) {
    session.settling = true;
    try {
      await settleAccruedWindow(deps.billing, sessionMap, session, sessionKey, { stopClock: () => mayStopClock(session) });
    } finally {
      session.settling = false;
    }
    if (sessionMap.getByKey(sessionKey) !== session) return;
  }
  noteIdleTime(deps, session);
}

/** Records how long the clock has stood still so far, and starts or ends the stretch as the clock does. */
function noteIdleTime(deps: Pick<SessionEndDeps, 'recordIdleTerminal'>, session: TerminalSession): void {
  if (!deps.recordIdleTerminal || !session.charge || session.workspaceId === undefined) return;
  const standing = session.connectedAt === undefined;
  if (standing && session.idle?.to === undefined) session.idle ??= { id: randomUUID(), from: Date.now() };
  if (session.idle === undefined) return;
  const { id, from, to } = session.idle;
  if (to !== undefined) session.idle = undefined;
  void deps
    .recordIdleTerminal({
      id, machine: session.sandboxId, workspaceId: session.workspaceId, driveId: session.driveId ?? null, charge: session.charge,
      from: new Date(from), to: new Date(to ?? Date.now()),
    })
    .catch((error) => {
      loggers.realtime.warn('Idle terminal time could not be recorded for the usage report', { error: error instanceof Error ? error.message : String(error) });
    });
}

/**
 * Pure: when this session was last ACTIVE — output produced, input typed, or
 * the PTY launched (creation seeds `lastInputAt`). This is what the task hold
 * feeds on rather than output alone: a typed prompt that kicks off a long
 * silent run is work in progress from the moment it is typed, not from the
 * agent's first byte.
 */
export function latestActivityAt(
  session: Pick<TerminalSession, 'lastOutputAt' | 'lastInputAt'>,
): number | undefined {
  const { lastOutputAt, lastInputAt } = session;
  if (lastOutputAt === undefined) return lastInputAt;
  if (lastInputAt === undefined) return lastOutputAt;
  return Math.max(lastOutputAt, lastInputAt);
}

/**
 * Arms the platform-task-hold heartbeat: one immediate tick — the viewer is
 * attached, so the hold must exist NOW, not a cadence from now — then one tick
 * per controller cadence (the documented 60s refresh against a 5m expiry) for
 * as long as the session is live. Each tick re-reads the session's CURRENT
 * attached/output state, so the same beat that refreshes a busy session's hold
 * deletes an idle one's. A module-level factory for the same reason as
 * `startSettleHeartbeat`: the long-lived callback captures only what it needs,
 * not the whole connect scope.
 */
function startTaskHoldHeartbeat(
  deps: Pick<SessionEndDeps, 'billing' | 'recordIdleTerminal'>,
  taskHold: TaskHoldController,
  sessionMap: TerminalSessionMap,
  session: TerminalSession,
  sessionKey: string,
): ReturnType<typeof setInterval> {
  const tick = () =>
    taskHold.tick({
      // `attached` means "a LIVE EXEC CONNECTION exists on the Sprite for a
      // viewer", not merely "a browser tab is open". A quiesced socket
      // (`isQuiesced`) is deliberately DOWN, so it gives the platform nothing
      // to keep the sandbox resident FOR, and holding the sprite up for it is
      // exactly the idle-cost bug this signal exists to close. Without this,
      // `planHold`'s `needHold = attached || agentRunning` would refresh the
      // hold forever behind any open tab — the watchdog would have gone quiet
      // while the hold went on pinning the Sprite, and the RAM bill would not
      // move.
      //
      // A viewer whose shell was paused out from under them gets it back
      // transparently: their next keystroke resumes the socket, and the shell's
      // own reconnect either reattaches the surviving session or falls back to a
      // fresh one (`planReconnect`) — the same recovery a returning DETACHED
      // viewer has always had.
      attached: session.viewers.size > 0 && !session.command.isQuiesced(),
      lastActivityAt: latestActivityAt(session),
      // Whether a STALE clock is trustworthy evidence of idleness.
      //
      // While DETACHED the exec socket may have died mid-run — the shell
      // deliberately never reconnects it — so the clock can freeze under an
      // agent that is still working. That is blind, and the controller then
      // keeps an existing hold rather than deleting it under an agent it can
      // no longer see. And a detached agent that FINISHES while the socket
      // survived still releases promptly: its PTY exit reaches onExit, whose
      // teardown ends the hold.
      //
      // An ATTACHED shell stays observable even once the watchdog quiets it,
      // which is why this is still just "any viewer attached". A shell is only
      // ever quiesced-while-attached BECAUSE its clock was already stale past
      // the idle window while the socket was live and watching (`attach-quiet`
      // is unreachable with fresh activity — see `planWatchdogResponse`). The
      // freeze is a CONSEQUENCE of idleness we observed, not a blindfold that
      // hides work. Passing `false` here instead would invert the policy and
      // pin the hold forever: `agentRunning` is
      // `isAgentActive(...) || (!activityObservable && holdExists)`, so an
      // unobservable session with a live hold counts as running by definition.
      activityObservable: session.viewers.size > 0,
    });
  tick();
  const interval = setInterval(() => {
    if (sessionMap.getByKey(sessionKey) !== session) { clearInterval(interval); return; }
    tick();
    void stopIdleClock(deps, sessionMap, session, sessionKey);
  }, taskHold.tickIntervalMs);
  return interval;
}

/** How long the connect will wait to hear which sessions a Sprite has. */
const LIST_SESSIONS_TIMEOUT_MS = 5_000;

/**
 * Whether the Sprite ACTUALLY still has this exec session — and whether we could
 * find out at all.
 *
 * `unknown` is a first-class answer, not a boolean in disguise. The caller does
 * two different things with the verdict, and only one of them may act on a guess:
 * what it tells the CLIENT (fail safe — see `resumedFor`) and what it records on
 * the SESSION, which every later reattach inherits for the next 30 minutes. A
 * transient 429 must not freeze a guess into that.
 */
type SessionLiveness = 'live' | 'gone' | 'unknown';

/**
 * `spriteExecId` on the row only records a session that existed at some point:
 * exec sessions do not survive a Sprite pause, and nothing ever clears the column
 * (see `updateSpriteExecId` — it only ever writes a new id over an old one).
 *
 * BOUNDED, because this gates the shell from opening at all. There is no
 * timeout anywhere in the `listSessions` chain, and a stalled control plane would
 * otherwise mean: no PTY, a concurrency slot and a billing hold both held, and —
 * because `finishCreate()` never runs — every subsequent connect for this shell
 * blocked behind the create claim. A shell that will not open and cannot be
 * retried is a far worse failure than not knowing whether its agent was running.
 */
async function sessionLiveness(sprite: SpriteInstanceLike, spriteExecId: string | null): Promise<SessionLiveness> {
  if (!spriteExecId) return 'gone';

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<'unknown'>((resolve) => {
      timer = setTimeout(() => resolve('unknown'), LIST_SESSIONS_TIMEOUT_MS);
    });
    const listing = sprite
      .listSessions()
      .then((sessions): SessionLiveness => (sessions.some((session) => session.id === spriteExecId) ? 'live' : 'gone'));

    return await Promise.race([listing, timeout]);
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What to TELL a client about an agent it may be about to type a starting prompt
 * into. Fails safe: an unknown liveness is reported as resumed, because the two
 * ways of being wrong are not symmetric — refusing to type at an agent that turns
 * out to be fresh costs the user a prompt they can retype, while typing at one
 * that turns out to be live can answer a confirmation it was waiting on.
 */
function resumedFor(liveness: SessionLiveness): boolean {
  return liveness !== 'gone';
}

/** The address a session is created for — the same `{shellId}` `checkAuth` takes. */
export interface ShellTarget {
  shellId: string;
}

export interface EnsureShellSessionRequest {
  assistantConversationId?: string;
  /** An assistant's request (signed IO), whichever agent it is; absent for a person's pane. */
  byAssistant?: boolean;
  /** Set with `byAssistant`: end a LOCAL terminal that opens without its owner's approval. */
  requireApproval?: boolean;
  /** The ALREADY-GRANTED access verdict for this target — `sessionKey`, `charge`, `driveId`, and the uncalled `resolveSandbox` thunk. */
  access: ShellAccessGranted;
  target: ShellTarget;
  /** Who this session is being started FOR (their credential) — the re-auth tick's identity while nobody is attached. */
  actor: AccessActor;
  /** Already clamped by the caller (the contract schema clamps on parse). */
  cols: number;
  rows: number;
  /**
   * The creating viewer, registered in the session literal BEFORE `openShell`
   * so output arriving between the shell opening and `setNew` still reaches
   * their pane.
   *
   * Absent = a HEADLESS start: the session begins with zero viewers, because
   * the thing that wanted it is an agent reading over HTTP, not a pane. That is
   * a supported state, not a degenerate one — a session whose humans have all
   * closed their tabs is already exactly this — but it does mean the
   * last-viewer-leaves transition that normally arms the reap never fires, so
   * this function arms it itself (see `armIdleReap` below).
   */
  viewer?: { key: string; viewer: TerminalViewer };
  /**
   * Has the requester gone away since asking? Checked at the last `await`
   * before the PTY exists, so an abandoned create declines instead of starting
   * an agent nobody will ever see. For a headless start, this is the HTTP
   * request's own connection — the web tier's `fetch` to this endpoint times
   * out sooner than a cold Sprite wake can finish, and without tracking that,
   * a client who gave up could see its retried input executed twice on a
   * create that finished after the fact. Addressed by KEY regardless: the next
   * `send_shell` finds whatever this create did or didn't leave behind.
   */
  abandoned: () => boolean;
  /**
   * Called SYNCHRONOUSLY once the session is installed — no await between it
   * and `openShell`.
   *
   * That is the whole reason this is a callback rather than the returned
   * `resumed`: awaiting this function's result is a microtask, and an attach
   * REPLAYS the session's scrollback immediately, so a caller that emitted
   * `ready` on the returned value would let that replay overtake it. A client
   * that types its starting prompt on first output would then type it into an
   * agent it has not yet been told was already running — precisely the hazard
   * `resumed` exists to prevent. The returned `resumed` is for callers with no
   * such race (a headless start has no client to overtake).
   */
  onStarted?: (resumed: boolean) => void;
}

export type EnsureShellSessionResult =
  /** A live session already held this key — the caller attaches to it rather than creating a second PTY. */
  | { kind: 'existing'; session: TerminalSession }
  | { kind: 'created'; session: TerminalSession; resumed: boolean }
  | {
      kind: 'failed';
      reason: 'abandoned' | 'denied' | 'insolvent' | 'open_failed';
      /** The deny reason, for the arms that have one — the caller decides how (and whether) to word it. */
      message?: string;
    };

/**
 * Get a live PTY session for this shell, creating one if there is none.
 *
 * THE one place a PTY is started. Both callers — a viewer's socket connect and
 * a headless agent-IO start — come through here, so the slot reservation, the
 * billing gate and window, the platform task hold, the settle and re-auth
 * heartbeats, and the per-key create serialization are written once and behave
 * identically no matter who asked.
 *
 * Emits nothing and knows no socket: every outcome is a returned value. The
 * socket caller turns those into `shell:error`/`ready`; the headless caller
 * turns them into an HTTP answer.
 */
export async function ensureShellSession(
  deps: ShellSessionDeps,
  request: EnsureShellSessionRequest,
): Promise<EnsureShellSessionResult> {
  const { sessionMap, openShell, openLocalShell, checkAuth, persistSpriteExecId, billing, createTaskHold, persistColdTail, persistOpened, recordIdleTerminal } = deps;
  const { access, target, actor, cols, rows, viewer } = request;
  const { shellId } = target;
  const { sessionKey } = access;
  /** Bundled once — see `SessionEndDeps`. Every teardown-path call below threads this through instead of `billing` alone. */
  const sessionEndDeps: SessionEndDeps = { billing, persistColdTail, recordIdleTerminal };

  // A session discovered here was found or created by SOMEONE ELSE — never
  // awaited into existence by this call — but handing it back is still only
  // safe if this caller is still there to receive it. A headless caller whose
  // request already timed out (`abandoned()` true) must not be told "here is
  // your session": `shell-io.ts` would go on to WRITE into it, and a retry
  // after that timeout would then run the same input twice — precisely the
  // race `abandoned` exists to close. `'abandoned'` costs nothing extra for
  // the socket path either: `connectFailureMessage` answers it with no
  // message, the same silent no-op `establishConnection`'s own (now
  // redundant, still harmless) abandonment check already produced.
  const alreadyLive = sessionMap.getByKey(sessionKey);
  if (alreadyLive !== undefined) {
    if (request.abandoned()) return { kind: 'failed', reason: 'abandoned' };
    return { kind: 'existing', session: alreadyLive };
  }

  // The cold path — slow (it resolves, and may wake, a Sprite), which makes it
  // exactly the window a double-mount's second connect lands in. Join a create
  // already in flight for this key rather than starting a second one: opening
  // a second PTY here is not merely wasteful, it is destructive. Both connects
  // would attach to the SAME persisted Sprite exec session, so discarding the
  // duplicate afterwards would SIGKILL the process the survivor is attached to.
  //
  // Loop rather than check once: if the create we waited on FAILED, another
  // connect may already have claimed the key behind it.
  for (;;) {
    const inFlight = sessionMap.pendingCreate(sessionKey);
    if (inFlight === undefined) break;
    await inFlight.catch(() => {});
    const created = sessionMap.getByKey(sessionKey);
    if (created !== undefined) {
      // Same reasoning as the `alreadyLive` check above — this join crossed a
      // real await (`inFlight`), the one place abandonment could have newly
      // become true since the caller last checked.
      if (request.abandoned()) return { kind: 'failed', reason: 'abandoned' };
      return { kind: 'existing', session: created };
    }
    // That create failed and installed nothing — see if another is in flight,
    // otherwise fall through and create it ourselves.
  }

  // Claim the key BEFORE the first await, so a connect that arrives while we
  // are resolving joins us instead of racing us. There is no await between the
  // loop's exit and this claim, so the claim is atomic w.r.t. the event loop.
  // The claim is released by the `finally` below, on every exit from the cold
  // path — success, denial, or throw.
  let finishCreate!: () => void;
  sessionMap.trackCreate(sessionKey, new Promise<void>((resolve) => { finishCreate = resolve; }));
  try {
    // ONLY now is a concurrency slot reserved and the Sprite resolved: a
    // reattach above returned without ever calling this. This runs the SHARED
    // `ensureAgentSessionSandbox` path — one code path with the web tier, so
    // concurrent provisioners CAS against the same store instead of fighting.
    const sandbox = await access.resolveSandbox();
    if (!sandbox.ok) {
      // resolveSandbox released the slot (if it had reserved one) and logged.
      return { kind: 'failed', reason: 'denied', message: sandbox.reason };
    }
    // Every teardown path below can race another (a PTY exit landing while the
    // idle reap is pending, a lost double-mount whose onExit fires later), and
    // the slot is a bare counter — releasing it twice silently hands back
    // capacity this connect never held, letting the user exceed their tier.
    // Collapse them: the slot goes back exactly once, whoever gets there first.
    let slotReleased = false;
    const releaseSlot = () => {
      if (slotReleased) return;
      slotReleased = true;
      sandbox.releaseSlot();
    };

    // Metering: place a flat-estimate hold for this NEW active window BEFORE
    // opening the shell (hibernated/idle time between sessions is free).
    // Settled at session end — see endShellSession. Deliberately NOT in
    // checkAuth: that also runs on every periodic re-auth tick below, which
    // must never place a second hold for the same still-open session.
    let holdId: string | undefined;
    // A LOCAL terminal (M2) runs on the owner's own machine: PageSpace meters no compute for it, so no window is held,
    // settled or charged — `charge` stays unset on the session, which makes every billing helper a no-op for it.
    const local = sandbox.backend === 'local' ? sandbox : null;
    if (billing && local === null) {
      // The slot is already reserved, and nothing owns it yet — no session
      // exists to release it on teardown. A gate that THROWS (a billing/DB blip)
      // would otherwise propagate straight out of onConnect with the slot still
      // held, and `activeByUser` is a process-lifetime counter: one transient
      // failure would lock a free-tier user (limit 1) out of shells on this
      // replica until the process restarts.
      let gateResult: Awaited<ReturnType<SandboxBillingDeps['gate']>>;
      try {
        gateResult = await billing.gate({ charge: access.charge });
      } catch (error) {
        releaseSlot();
        throw error;
      }
      if (!gateResult.allowed) {
        releaseSlot();
        // WAL-9: an org pool that is missing, paused or empty says so, as does a payer with too many
        // runs open — nothing was opened.
        const message = computeRefusalMessage(gateResult);
        return { kind: 'failed', reason: 'insolvent', ...(message !== undefined ? { message } : {}) };
      }
      holdId = gateResult.holdId;
    }
    const connectedAt = Date.now();

    const { sandboxId } = sandbox;

    // Resolved BEFORE the shell opens, deliberately. It is the answer to
    // "was this agent already running", and it must be in hand by the time
    // `ready` is emitted — which has to leave with NO await between it and
    // `openShell`, or the shell's first output can reach the client before
    // `ready` does. A client that types a starting prompt on first output
    // would then type it without yet knowing the agent was resumed, which is
    // precisely the hazard `resumed` exists to prevent.
    // A local terminal is always a FRESH process: nothing on the machine outlives the channel it was opened on.
    const liveness = sandbox.backend === 'local' ? 'gone' : await sessionLiveness(sandbox.sprite, sandbox.spriteExecId);
    const resumed = resumedFor(liveness);

    // The verdict has to CONSTRAIN the attach, not merely predict it.
    //
    // `openPtyShell` attaches to a `sessionId` optimistically — it does not
    // consult this verdict — so handing it the stored id while telling the
    // client `resumed: false` would be a bet that the listing was right. Lose
    // that bet (the listing omits a session `attachSession` then binds to) and
    // the bridge is attached to a LIVE agent having just told the client it was
    // safe to type into. `resumed` is the only defence on this path.
    //
    // So a `gone` verdict makes ITSELF true: no id, a genuinely fresh session,
    // and the prompt is correct by construction. Anything else (`live`, or an
    // `unknown` we could not settle) keeps the id — abandoning a running agent
    // to start a second one is the worse error, and it is the same policy
    // `planReconnect` already applies on every reconnect.
    const attachSessionId = sandbox.backend === 'local' || liveness === 'gone' ? undefined : (sandbox.spriteExecId ?? undefined);

    // The pane is already gone. Do not START the agent just to reap it.
    //
    // Tearing an abandoned create down AFTER the fact is safe (nobody else is
    // watching a PTY that did not exist a moment ago) — but safe is not free. The
    // reap is armed for DETACHED_IDLE_MS, so a pane closed during a cold boot
    // would hold a concurrency slot and bill the session's payer for thirty
    // minutes of Sprite runtime for an agent nobody ever saw. On the free tier
    // (one shell) that is a thirty-minute lockout — a smaller version of the
    // very harm this machinery exists to prevent.
    //
    // This is the last `await` before the PTY exists, and everything from here to
    // `setNew` is synchronous, so no abandonment can slip past this check. Nothing
    // is stranded by leaving: the key claim is released in the `finally` below, so
    // a racer parked on it wakes, finds no session, and creates one itself.
    if (request.abandoned()) {
      releaseSlot();
      if (holdId) void billing?.releaseHold(holdId).catch(() => {});
      return { kind: 'failed', reason: 'abandoned' };
    }

    const session: TerminalSession = {
      command: null as unknown as PtyShell,
      sandboxId,
      sessionKey,
      lastViewerActor: actor,
      spriteExecId: attachSessionId,
      releaseSlot,
      ...(local === null && { charge: access.charge }),
      ownerId: access.ownerId,
      actorId: access.actorId,
      holdId,
      connectedAt,
      // First-class attribution (Terminal Epic 3 usage-breakdown fix): the
      // session's own drive (already resolved onto the access verdict) and its
      // own agent_workspaces.id (resolved onto the sandbox result) — no page
      // grouping, since a session is drive-level, not page-anchored.
      driveId: access.driveId ?? undefined,
      workspaceId: sandbox.workspaceId,
      shellId: sandbox.shellId,
      // The creator is viewer #1, registered in the literal — BEFORE
      // `openShell` — so output arriving between the shell opening and
      // `setNew` still reaches their pane (`onOutput` reads `viewers` live).
      // A headless start has no such pane and begins empty.
      viewers: new Map(viewer ? [[viewer.key, viewer.viewer]] : []),
      scrollback: [],
      hasOutput: false,
      // The launch itself is the session's first activity: an agent booted
      // with a command that works silently must hold its sprite up through
      // that silence, not wait for its first byte of output.
      lastInputAt: Date.now(),
      // Fails safe, EXACTLY as the wire does. The reattach path has no way to
      // say "unknown" — it re-derives `resumed` from this field — so recording
      // `false` for an unknown liveness would put a live agent straight back
      // into the window this field exists to close: `hasOutput` is still false
      // in the moment before its first byte, and a pane re-mounting there (a
      // torn-down mount carries its unspent prompt into the next connect) would
      // be told "fresh boot, safe to type".
      //
      // Recording `true` for an unknown costs a prompt the user retypes, and it
      // stops costing anything the instant the agent speaks and `hasOutput`
      // takes over. Recording `false` costs a line typed into a live agent
      // sitting at a confirmation. The asymmetry decides it.
      resumedAtCreate: resumed,
      scrollbackBytes: 0,
      // 'none' promises that opening asks the owner, so only a start that ends
      // an unapproved open may say it: input is held until the terminal opens.
      ...(local !== null && { openedBy: !request.byAssistant ? ('owner' as const) : request.requireApproval ? ('none' as const) : ('assistant' as const) }),
      reAuthInterval: undefined,
      idleTimer: undefined,
    };

    // Serializes this shell's spriteExecId writes — see `onSessionId`.
    let persistQueue: Promise<void> = Promise.resolve();

    const launch = resolveShellCommand({
      command: sandbox.command,
      args: sandbox.args,
      commandOverride: sandbox.commandOverride,
    });

    const recordOpener = (openedShellId: string, openedBy: TerminalOpener, openedAt = new Date(), retriesLeft = RECORD_OPENER_RETRIES): void => {
      void persistOpened?.({ shellId: openedShellId, openedBy, openedAt }).catch((error) => {
        loggers.realtime.error('Failed to record who opened a terminal', error instanceof Error ? error : new Error(String(error)), { sessionKey, retriesLeft });
        // Same `openedAt`, so a late retry never overwrites a newer opening or a final output.
        if (retriesLeft > 0) setTimeout(() => recordOpener(openedShellId, openedBy, openedAt, retriesLeft - 1), RECORD_OPENER_RETRY_MS).unref();
      });
    };

    /** The local terminal (M2): the same output/exit plumbing as a Sprite shell, plus the owner's approval state. */
    const openLocal = (target: Extract<ShellSandboxResult, { backend: 'local' }>): PtyShell => {
      if (openLocalShell === undefined) throw new Error('local terminals are not configured on this realtime process');
      return openLocalShell({
        envId: target.envId,
        workspaceId: target.workspaceId,
        shellId: target.shellId,
        assistantConversationId: request.assistantConversationId,
        requireApproval: request.requireApproval,
        actor: { userId: actor.userId, authentication: actor.via === 'credential' ? actor.authentication : null },
        cols,
        rows,
        ...localLaunch({ command: target.command, args: target.args, commandOverride: target.commandOverride }),
        onOutput: (data) => {
          session.lastOutputAt = Date.now();
          appendScrollback(session, data);
          broadcastOutput(session, data);
        },
        onExit: (exitCode) => {
          session.releaseSlot();
          loggers.realtime.info('Local shell session closed', { exitCode, sandboxId, sessionKey });
          broadcastApproval(session, null);
          broadcastClosed(session, exitCode);
          endShellSession(sessionEndDeps, sessionMap, session, sessionKey);
        },
        onApproval: (approval) => broadcastApproval(session, approval),
        onOpened: ({ approved }) => {
          const openedBy: TerminalOpener = !request.byAssistant ? 'owner' : approved ? 'assistant_approved' : 'assistant';
          session.openedBy = openedBy;
          recordOpener(target.shellId, openedBy);
        },
      });
    };

    let shell: PtyShell;
    try {
      shell = sandbox.backend === 'local'
        ? openLocal(sandbox)
        : openShell({
        sprite: sandbox.sprite,
        cols,
        rows,
        sessionId: attachSessionId,
        command: launch.command,
        args: launch.args,
        cwd: sandbox.cwd,
        // The watchdog's idle signal, read off the SAME clock the Tasks API
        // hold ticks on (`startTaskHoldHeartbeat` below): once this session
        // has been idle long enough for the platform hold to be dropped, the
        // watchdog stops reattaching for it too, instead of reconnecting to
        // the Sprite every ~45s for a viewer who is only watching an idle
        // prompt. The next keystroke reattaches transparently. See
        // `planWatchdogResponse`'s `attach-quiet`.
        //
        // `undefined` — "no trustworthy idleness signal, keep the socket up" —
        // for the ONE session whose silence proves nothing: a RESUMED agent
        // that has not yet emitted a byte to us. It was verified live at
        // connect, so it may be mid-run and merely thinking; our clock holds
        // nothing but the connect stamp, and letting that age into a quiet
        // verdict would drop the hold (see the tick below) and pause the
        // sprite under a working agent. This is the SAME trust rule
        // `disconnectConnection` already applies to its own hold tick
        // (`hasOutput || !resumedAtCreate`) — silence is only evidence of
        // idleness once we have heard this session speak at least once. The
        // moment it does, `hasOutput` flips and the normal idle window governs.
        getLastActivityAt: () =>
          (session.hasOutput || !session.resumedAtCreate ? latestActivityAt(session) : undefined),
        // The window the hold is ACTUALLY judging idleness on — configurable
        // (`SPRITE_TASK_HOLD_REFRESH_MS`), so it is read from the controller
        // rather than assumed to be the default. Both signals must answer "may
        // this sprite pause?" on the same window or they contradict each other.
        // A getter because the controller is built after this shell is opened;
        // `undefined` (no hold wired) falls back to `TASK_HOLD_AGENT_IDLE_MS`.
        getIdleMs: () => session.taskHold?.agentIdleMs,
        onOutput: (data) => {
          // The hold's "agent output is flowing" signal — kept fresh here so
          // a DETACHED session with an agent mid-run keeps its sprite up.
          session.lastOutputAt = Date.now();
          appendScrollback(session, data);
          broadcastOutput(session, data);
        },
        onExit: (exitCode) => {
          session.releaseSlot();
          loggers.realtime.info('Shell session closed', { exitCode, sandboxId, sessionKey });
          broadcastClosed(session, exitCode);
          // Clears all of the session's timers (re-auth, settle heartbeat, idle).
          endShellSession(sessionEndDeps, sessionMap, session, sessionKey);
        },
        // A fresh Sprite session was created and announced its own id (on its
        // own socket — see `readSessionInfoId`): this shell's first PTY, or a
        // replacement for a spriteExecId left dangling by a pause. Persist
        // it so the next cold connect reattaches to THIS session. The id is
        // authoritative, so it can never name a sibling shell's session —
        // which is precisely what the retired listSessions before/after diff
        // could not guarantee on a Sprite with concurrent shells.
        //
        // Writes are CHAINED, not fired in parallel. A flapping Sprite can
        // create session A, drop, and create session B in quick succession;
        // two independent un-awaited UPDATEs race, and if A's lands last the
        // DB ends up naming the session that is already dead, sending the next
        // cold connect at a corpse. Serializing keeps the last write the last
        // session. A failed write is logged and does NOT break the chain — the
        // next session's id still gets its turn.
        onSessionId: (sessionId) => {
          session.spriteExecId = sessionId;
          persistQueue = persistQueue
            .then(() => persistSpriteExecId({ shellId: sandbox.shellId, spriteExecId: sessionId }))
            .catch((error) => {
              loggers.realtime.error('Failed to persist shell session id', error instanceof Error ? error : new Error(String(error)), {
                sessionKey,
              });
            });
        },
      });
    } catch {
      releaseSlot();
      if (holdId) void billing?.releaseHold(holdId).catch(() => {});
      return { kind: 'failed', reason: 'open_failed' };
    }

    session.command = shell;
    sessionMap.setNew(sessionKey, viewer?.key, session);
    // Recorded from the start, not only once the machine opens it, so a listing
    // does not offer a terminal still waiting for its owner. Opening records it again.
    if (session.openedBy !== undefined && session.openedBy !== 'none') recordOpener(sandbox.shellId, session.openedBy);

    // Nobody is watching this PTY — a HEADLESS start. The reap that collects a
    // viewer-less session (releasing its slot and settling its billing) is
    // normally armed by the last viewer LEAVING, a transition a session that
    // never had one cannot reach. Arm it here instead, so a shell an agent
    // started and then forgot about is collected on the same clock as one a
    // human opened and closed — rather than running, billing and holding a
    // slot for the life of the process.
    //
    // Deliberately NOT paired with `setViewerAttached(false)`: the shell opens
    // attached, and an agent reading this session's bytes over `read_shell`
    // is as real a consumer of them as a pane is. An idle headless session
    // still quiets its own socket through the watchdog's `attach-quiet`
    // verdict, and the next `send_shell` resumes it — so keeping it attached
    // costs no sprite residency, and losing output an agent asked for would.
    if (session.viewers.size === 0) armIdleReap(sessionEndDeps, sessionMap, session);

    // Sprites Tasks API hold: tell the platform work is in progress so the
    // sprite can't cold-pause an agent mid-run — and stop telling it the
    // moment nothing is (see startTaskHoldHeartbeat). Armed only on the cold
    // path: a reattach joins a session whose controller and heartbeat already
    // live for exactly as long as the session does (cleared in
    // endShellSession).
    if (createTaskHold && sandbox.backend !== 'local') {
      session.taskHold = createTaskHold({ sprite: sandbox.sprite, sessionKey });
      session.holdInterval = startTaskHoldHeartbeat({ billing, recordIdleTerminal }, session.taskHold, sessionMap, session, sessionKey);
    }

    // Heartbeat settle (see SETTLE_HEARTBEAT_MS): bill the accrued window and
    // re-hold on an interval so a realtime restart loses at most one interval
    // of runtime, not the whole session. A gate DENIAL (payer out of credits)
    // tears the session down exactly like a failed re-auth below.
    if (billing && local === null) {
      session.settleInterval = startSettleHeartbeat(billing, sessionMap, session, sessionKey, persistColdTail);
    }

    // Periodically re-check authorization while the session is alive.
    //
    // This re-check reserves NOTHING: it never calls `resolveSandbox`, so it
    // takes no concurrency slot and has none to hand back. That is load-bearing,
    // not incidental — while the slot lived in the access check, this tick
    // competed with the very session it was checking. A free-tier user (limit 1)
    // whose one live session already held the only slot failed to acquire a
    // second, the tick read that `concurrency_limit` as a REVOKED authorization,
    // and tore the session down ~60s after it opened.
    //
    // Re-auth is PER-VIEWER (issue #2093): with N viewers attached, checking any
    // single identity would turn fan-out into a hole — a viewer whose access was
    // revoked would keep receiving output because someone else, still
    // authorized, was the one being checked. So every attached viewer is
    // checked (once per DISTINCT userId — two panes of one user are one DB
    // check) and a failing viewer is evicted INDIVIDUALLY (`evictViewer`):
    // their pane learns why, their registry entry and socket binding go, and
    // everyone else streams on uninterrupted. Their socket's own
    // `activeConnectionIds` entry goes stale, which is harmless — see
    // `removeViewer`. While DETACHED the tick keeps running DB-only checks
    // against the LAST attacher — whoever was watching when the session went
    // dark, or, for a headless start, whoever the agent was acting as —
    // because the PTY/agent process a viewer-less session leaves running
    // is not idle just because nobody is looking at it, and a revoked user's
    // still-running process must not get to keep executing, unsupervised,
    // until the 30-min idle reap. (Skipping the check while detached would
    // also buy nothing toward Sprite pause/billing — an open exec session
    // already counts as Sprite activity on its own, per
    // docs.sprites.dev/concepts/lifecycle.) And when the eviction loop
    // empties the viewer set and the last attacher is among the revoked, the
    // session is torn down IMMEDIATELY — no one-tick grace for an
    // unsupervised revoked process.
    //
    // A `checkAuth` that THROWS fails CLOSED (SEC-3), in BOTH the attached and
    // detached shapes: a credential whose access cannot be re-decided is
    // treated as revoked — the viewer is evicted, and a detached session whose
    // last attacher cannot be re-decided is torn down. A shell is code
    // execution; keeping it open on an unverifiable credential is the wrong
    // default, and the viewer can simply reconnect once the DB is back. The
    // throw is still CAUGHT here, never rethrown: an async interval callback's
    // rejection is unhandled, and this process installs no unhandledRejection
    // hook, so one DB blip would otherwise take down every session on the replica.
    //
    // `reauthing` mirrors `startSettleHeartbeat`'s `settling` guard: an
    // async interval body can outlive its own cadence when the DB is slow,
    // and overlapping ticks would stack redundant per-user auth queries onto
    // the very DB that is already struggling.
    let reauthing = false;
    const reAuthInterval = setInterval(async () => {
      const liveSession = sessionMap.getByKey(sessionKey);
      if (!liveSession) { clearInterval(reAuthInterval); return; }
      if (reauthing) return;
      reauthing = true;
      try {
        const attachedViewers = [...liveSession.viewers.entries()];
        // Each distinct CREDENTIAL is checked, not each user: two panes of one person can hold different
        // credentials (a fresh sign-in and a stale one), and an org's sign-in policy (SEC-2/3) refuses per credential.
        const actors = attachedViewers.length > 0
          ? [...new Set(attachedViewers.map(([, v]) => v.actor))]
          : [liveSession.lastViewerActor];

        const revoked = new Set<AccessActor>();
        await Promise.all(
          actors.map(async (actor) => {
            try {
              const result = await checkAuth({ actor, shellId });
              if (!result.ok) revoked.add(actor);
            } catch (error) {
              // Fail closed — see above.
              revoked.add(actor);
              loggers.realtime.warn('Shell re-auth check failed; revoking the credential (fail closed)', {
                sessionKey,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }),
        );

        // Re-check liveness after the await: another actor (heartbeat
        // insolvency, PTY exit, idle reap) may have torn the session down
        // while checkAuth ran — acting on the stale reference would double
        // kill/broadcast.
        if (sessionMap.getByKey(sessionKey) !== liveSession) {
          clearInterval(reAuthInterval);
          return;
        }

        for (const [viewerKey, attached] of attachedViewers) {
          if (!revoked.has(attached.actor)) continue;
          // Still the SAME viewer entry? It may have detached during the await —
          // and a same-key rejoin is a fresh object, checked next tick.
          if (liveSession.viewers.get(viewerKey) !== attached) continue;
          evictViewer(sessionEndDeps, sessionMap, liveSession, viewerKey, attached, 'Session access revoked');
        }

        // Whole-session teardown ONLY with nobody watching: re-derived from
        // the live registry, not the pre-await snapshot, because an
        // authorized viewer can join DURING the checkAuth round-trip
        // (attachToLiveSession runs synchronously off another socket's
        // event) — the session object is unchanged so the identity guard
        // above cannot see them, and killing the PTY under a fully
        // authorized, just-joined pane would be exactly the takeover-era
        // harm the multi-viewer change removed. If viewers exist now, they
        // were either checked this tick (and the revoked ones evicted) or
        // they joined mid-check and are checked next tick.
        if (liveSession.viewers.size === 0 && revoked.has(liveSession.lastViewerActor)) {
          teardownShellSession(sessionEndDeps, sessionMap, liveSession, sessionKey, -2);
        }
      } finally {
        reauthing = false;
      }
    }, 60_000);

    session.reAuthInterval = reAuthInterval;

    // Still inside the synchronous span that began at `openShell` — see
    // `onStarted`. Nothing above has awaited, so a socket caller's `ready` emit
    // leaves ahead of any output this shell has already produced.
    request.onStarted?.(resumed);

    return { kind: 'created', session, resumed };
  } finally {
    // Release the key claim on EVERY exit from the cold path — success, denial
    // or throw — so a failed create never wedges the key against future connects.
    finishCreate();
  }
}

/**
 * Pure: what a client is TOLD when a create failed, or `undefined` when it is
 * told nothing.
 *
 * A separate function from the create itself because the create must not know
 * about sockets, and because these strings are a wire contract the pane renders
 * verbatim — each is the `shell:*` family's spelling of the message the
 * predecessor emitted, so the Phase 6 client matches on exactly these.
 *
 * `'abandoned'` is the `undefined` arm rather than a message nobody reads: the
 * pane that asked has gone, and the create already released the slot and hold
 * it had taken. Total over the failure type, so a new arm cannot be added
 * without deciding what it says.
 */
export function connectFailureMessage(failure: Extract<EnsureShellSessionResult, { kind: 'failed' }>): string | undefined {
  switch (failure.reason) {
    case 'abandoned':
      return undefined;
    case 'denied':
      // A plan-limit refusal is not an access denial. The user has every right
      // to this shell and has run out of allowance, so telling them "access
      // denied" sends them looking for a permissions problem that does not
      // exist. Same distinction the HTTP routes draw (429 vs 403).
      //
      // Worded in the UI's vocabulary, not the backend's. This string is written
      // straight into a terminal pane a HUMAN is reading, and the project's
      // vocabulary rule is that "session" is the AI/tool/backend word while the
      // UI says agents, conversations and sandboxes — the same object the status
      // chip beside this pane calls a sandbox. The tool-facing version of this
      // refusal (`DENIAL_MESSAGES.session_limit_reached`) does say "session",
      // correctly: its reader is an agent.
      if (failure.message === 'session_limit_reached') return 'Your plan\'s limit for running sandboxes is already in use — stop one before starting another.';
      // A LOCAL environment the person cannot reach right now (M2): say what to do, not the internal verdict.
      if (failure.message === 'local_revoked') return 'This terminal ran on a computer whose enrollment was revoked: enroll it again to use it.';
      if (failure.message === 'local_not_allowed') return 'Terminals are not allowed on this environment: allow "Terminal" in its settings.';
      if (failure.message === 'local_owner_only') return 'This terminal runs on its owner\'s own computer: only they can open or use it.';
      if (failure.message === 'local_refused') return 'This terminal runs on your own computer, which PageSpace cannot reach right now. Run "pagespace env connect" on it and try again.';
      if (isMachineFundingRefusal(failure.message)) return MACHINE_FUNDING_MESSAGES[failure.message];
      return `Shell access denied: ${failure.message ?? 'unknown'}`;
    case 'insolvent':
      return failure.message ?? 'Insufficient credits to open a shell session.';
    case 'open_failed':
      return 'Failed to open shell session';
  }
}

/**
 * The key a session is filed under on its VIEWER side: a socket's own
 * server-assigned id, namespaced by the client-minted `connectionId` it
 * multiplexes (several panes share one socket). Exported so `index.ts`'s
 * `shell:connect` handler can look up the just-registered session by the
 * SAME key `onConnect` files it under, without re-spelling the format
 * inline — see `buildShellHandlers`'s internal `socketKey` (below) for why
 * the namespacing exists.
 */
export function composeSocketKey(socketId: string, connectionId: string): string {
  return `${socketId}\u0000${connectionId}`;
}

export function buildShellHandlers({
  sessionMap,
  openShell,
  openLocalShell,
  checkAuth,
  socket,
  persistSpriteExecId,
  billing,
  createTaskHold,
  recordIdleTerminal,
  persistColdTail,
  persistOpened,
  windowClaimLock,
}: ShellHandlerDeps): ShellHandlers {
  /** Bundled once per handler build — see `SessionEndDeps`. Every teardown-path call threads this through instead of `billing` alone. */
  const sessionEndDeps: SessionEndDeps = { billing, persistColdTail, recordIdleTerminal };

  /**
   * Every connectionId this SOCKET currently has a live shell session under.
   * `buildShellHandlers` is instantiated once per socket connection (see
   * `apps/realtime/src/index.ts`), so this closure is exactly as socket-scoped
   * as `socket` itself — a real socket disconnect (browser tab closed/reloaded)
   * needs to tear down ALL of them, not just one pane's.
   */
  const activeConnectionIds = new Set<string>();

  /**
   * Connections inside `onConnect` — i.e. anywhere between the payload validating
   * and the connection landing in `activeConnectionIds`. That covers the access
   * check, waiting on a create another pane already has in flight, and the cold
   * create itself (provisioning or waking a Sprite, asking which sessions it
   * has, exec'ing the agent). Seconds, on a cold boot.
   *
   * A pane that goes away inside that window (the tab closed, the user switched
   * views, StrictMode's double-mount) sends its `shell:disconnect` BEFORE the
   * connect has registered anything to disconnect. Without this set the message
   * lands on nothing and the connect finishes into the void — and EVERY exit
   * from that void leaves a live PTY with no viewer:
   *
   *   - a cold create installs a session that is never detached, so it never arms
   *     the idle reap that releases its concurrency slot and settles its billing;
   *   - an attach (the reattach fast path, or a racer that lost a double-mount)
   *     is WORSE — it CANCELS a pending idle reap and registers a viewer for a
   *     socket that is already gone.
   *
   * Either way nothing collects it: an agent CLI sits at its prompt forever, and no
   * further disconnect can arrive for a socket that has already left. It runs for
   * the life of the process. On the free tier (one shell) that locks the user out.
   *
   * So the window is the WHOLE of `onConnect`, and every path out of it DECLINES
   * rather than binding-and-undoing. Both halves of that matter:
   *
   *   - An ATTACH must not happen, because `attachToLiveSession` adds a viewer
   *     entry nothing will ever remove — no disconnect can arrive for a pane that
   *     already left — so the session would count a ghost among its viewers
   *     forever: the "last viewer leaves" transition (watchdog quiet, task-hold
   *     release, idle reap) never fires, and the PTY runs for the life of the
   *     process. Declining leaves the session exactly as it was: its live
   *     viewers, or a reap already ticking.
   *   - A CREATE must not happen either. Tearing an abandoned create down afterwards
   *     is safe (nobody else is watching a PTY that did not exist a moment ago) but
   *     it is not free: the reap is armed for DETACHED_IDLE_MS, so it would hold a
   *     concurrency slot and bill the session's payer for thirty minutes of Sprite
   *     runtime for an agent nobody ever saw.
   *
   * The check sits after the last `await` before the PTY exists (`sessionLiveness`);
   * `openShell` is synchronous, so nothing can be abandoned between the check and the
   * session being installed. Once installed, an ordinary disconnect collects it.
   */
  const connectingConnectionIds = new Set<string>();
  /** Connects whose pane went away before they had bound a session. */
  const abandonedWhileConnecting = new Set<string>();

  /** The pane behind this connect is already gone — see `connectingConnectionIds`. */
  function abandoned(connectionId: string): boolean {
    return abandonedWhileConnecting.has(connectionId);
  }

  /**
   * The key a session is filed under on its VIEWER side — see
   * `composeSocketKey`'s doc for why this is namespaced by the socket id
   * rather than the bare, client-minted `connectionId`.
   */
  const socketKey = (connectionId: string) => composeSocketKey(socket.id, connectionId);

  function disconnectConnection(connectionId: string) {
    const session = sessionMap.getBySocket(socketKey(connectionId));
    activeConnectionIds.delete(connectionId);
    if (!session) return;
    // Removing the viewer's registry entry IS the silencing: nothing emits to
    // this pane again. Other viewers (and the detach transition, when this was
    // the last one) are `removeViewer`'s business.
    removeViewer(sessionEndDeps, sessionMap, session, socketKey(connectionId));
  }

  /**
   * The one place a viewer entry is built — the create path registers the
   * creator through this too, so the wire contract (two event names, two
   * payload shapes, the connectionId tag the client routes panes by) is
   * spelled exactly once and joiner panes can never drift from creator panes.
   */
  const makeViewer = (connectionId: string, actor: AccessActor): TerminalViewer => ({
    actor,
    emitOutput: (data) => socket.emit('shell:output', { data, connectionId }),
    emitClosed: (exitCode) => socket.emit('shell:closed', { exitCode, connectionId }),
    emitError: (message) => socket.emit('shell:error', { message, connectionId }),
    // A local terminal waiting for its owner (M2): the pane offers Approve; `null` clears it.
    emitApproval: (approval) => socket.emit('shell:approval', { approval, connectionId }),
  });

  /**
   * JOIN this connection to an ALREADY-RUNNING session and hand the viewer its
   * buffered scrollback: cancel any pending idle reap, add a viewer entry for
   * this socket+pane, and add its socket binding. Reserves nothing and touches
   * no Sprite. Any number of viewers may be attached at once (issue #2093) —
   * joining never disturbs the viewers already watching, each gets output
   * tagged with its own connectionId, and every attached authorized viewer can
   * type (deliberate tmux-style free-for-all; there is no driver/write-lock).
   *
   * Two paths land here: the tab-back fast path (`planConnect` -> 'reattach'),
   * and a cold-path racer that lost a double-mount (see `onConnect`) — both are
   * "someone else's PTY is already live under this key; join it".
   */
  function attachToLiveSession(session: TerminalSession, connectionId: string, viewerActor: AccessActor) {
    // Registration first, and all three tracking structures in one
    // uninterrupted block: the registry entry, its socket binding, and this
    // socket's connection set are pure Map/Set writes that cannot throw, so
    // the viewer is either fully tracked or not tracked at all. The fallible
    // calls (the shell resume, the task-hold tick) come AFTER — if one of
    // them throws, every tracking entry exists and an ordinary disconnect
    // still collects this viewer. The reverse order would leave a GHOST: a
    // registry entry in no tracking set, which nothing can ever remove, so
    // `viewers.size` never returns to zero and the last-viewer transition —
    // the reap, the slot release, the billing settle behind it — never fires
    // for the life of the process.
    session.viewers.set(socketKey(connectionId), makeViewer(connectionId, viewerActor));
    sessionMap.addBinding(session.sessionKey, socketKey(connectionId));
    activeConnectionIds.add(connectionId);
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    // The most recent attacher — the identity the re-auth tick falls back to
    // while the session is detached. Attached viewers are each checked
    // individually off the registry entry added above.
    session.lastViewerActor = viewerActor;
    // A viewer is here: let the shell reattach lazily if its watchdog went quiet
    // while detached (sprites-shell.ts's `setViewerAttached`) — a no-op when a
    // live viewer already has the connection up, since output is already flowing.
    // Called on EVERY join, not just the first: idempotent, and a joiner waking
    // a quiesced shell is wanted regardless of how many others are watching.
    session.command.setViewerAttached(true);
    // The line above resumes a shell that quiesced while they were gone, which
    // wakes the Sprite — so the payer is consuming a sandbox again and the
    // billing clock (stopped at the quiesce — see `settleAccruedWindow`'s
    // `stopClock`) restarts HERE, not at the next ten-minute heartbeat. A no-op
    // for a session that never quiesced: its clock never stopped. A restarted window is re-gated at
    // once (review #2761): a payer that cannot pay now — a lapsed org — gets no unheld tail.
    if (resumeBillingClock(session)) void regateResumedWindow(sessionEndDeps, sessionMap, session, session.sessionKey);
    // A viewer is back AND the `setViewerAttached(true)` above has just resumed
    // the shell's socket, so the hold (deleted while idle) is re-created
    // immediately rather than waiting out a heartbeat interval. Derived, not
    // hardcoded `true`: `attached` means "a LIVE exec connection exists" (see
    // `startTaskHoldHeartbeat`), and a viewer alone no longer earns a hold.
    // Both terms are necessarily true right here — the resume clears quiescence
    // synchronously — so this is the same value either way; deriving it is what
    // keeps the two tick sites from drifting apart.
    session.taskHold?.tick({
      attached: session.viewers.size > 0 && !session.command.isQuiesced(),
      lastActivityAt: latestActivityAt(session),
      activityObservable: true,
    });
    // `resumed` says the agent was ALREADY DOING THINGS before this connect, so a
    // client holding a starting prompt must not type it. Asking `hasOutput` rather
    // than "is the scrollback non-empty": one chunk over the scrollback cap is
    // trimmed straight back off, leaving an empty buffer for a session that has
    // been producing output for hours. A session that has emitted NOTHING is the
    // boot a pane is still waiting for (a re-mount onto a silent cold start), and
    // may still be prompted.
    socket.emit('shell:ready', {
      scrollback: session.scrollback.join(''),
      resumed: session.hasOutput || session.resumedAtCreate,
      connectionId,
    });
    // A local terminal still waiting for its owner's approval (M2): this pane offers Approve too.
    if (session.pendingApproval) socket.emit('shell:approval', { approval: session.pendingApproval, connectionId });
  }

  /**
   * The connect proper, once the payload is known good. Its caller holds the
   * connection in `connectingConnectionIds` for the whole of it — every path out
   * of here either binds a session (and settles any abandonment) or binds nothing.
   */
  /** Deliver accepted input to the PTY. */
  function writeInput(session: TerminalSession, data: string) {
    // Input is activity for the task hold: a typed prompt is work in
    // progress even before the agent's first byte of output.
    session.lastInputAt = Date.now();
    // A keystroke also RESUMES a quiesced shell (sprites-shell.ts's `write`
    // pays back the swallowed watchdog trip), which wakes the Sprite and
    // re-takes the platform hold — so the payer starts consuming a sandbox
    // again, and the billing clock has to start with it. Done here, at the
    // instant of the keystroke, rather than at the next heartbeat: that is
    // ten minutes away (`SETTLE_HEARTBEAT_MS`), and every one of those
    // minutes would otherwise be billed as free. A restarted window is re-gated at once
    // (review #2761), so a payer that cannot pay now gets no unheld tail.
    if (resumeBillingClock(session)) void regateResumedWindow(sessionEndDeps, sessionMap, session, session.sessionKey);
    session.command.write(data);
  }

  /**
   * Input waiting on a typist's billing claim, per connection, so keystrokes are written in the
   * order they were typed while the claim's gate is in flight (review 5407898542 P2-3).
   */
  const pendingInput = new Map<string, Promise<void>>();
  /** A refused typist's input is refused without re-asking the gate until this instant. */
  const typingRefusedUntil = new Map<string, { until: number; message?: string }>();

  /** Whether `typist` sending input would move the window: a metered session someone else holds. */
  function typingMovesWindow(session: TerminalSession, typist: string): boolean {
    return billing !== undefined && session.charge !== undefined && typist !== '' && session.actorId !== typist;
  }

  function refuseInput(connectionId: string, message: string | undefined) {
    socket.emit('shell:error', {
      message: message ?? 'Shell input refused: compute could not be charged to you',
      // The PTY never saw it, so the binding is still good (see the oversized-input refusal).
      recoverable: true,
      ...(connectionId !== socket.id ? { connectionId } : {}),
    });
  }

  /**
   * The typist takes the window before their input reaches the PTY (claimBillingWindow). Refused:
   * the input is dropped and the pane told why, and for TYPIST_REFUSAL_MEMO_MS further input from
   * that connection is refused without another gate read — a capped person typing is not a query
   * per keystroke.
   */
  async function claimTypingWindow(session: TerminalSession, connectionId: string, typist: string): Promise<boolean> {
    if (!billing) return true;
    const memo = typingRefusedUntil.get(connectionId);
    if (memo && Date.now() < memo.until) {
      refuseInput(connectionId, memo.message);
      return false;
    }
    const claim = await claimBillingWindow(billing, sessionMap, session, typist, windowClaimLock);
    if (claim.ok) {
      typingRefusedUntil.delete(connectionId);
      return true;
    }
    typingRefusedUntil.set(connectionId, { until: Date.now() + TYPIST_REFUSAL_MEMO_MS, ...(claim.message ? { message: claim.message } : {}) });
    refuseInput(connectionId, claim.message);
    return false;
  }

  async function establishConnection(value: ShellConnectPayload, connectionId: string) {
    // Dimensions were clamped by the contract schema on parse.
    const { shellId, cols, rows } = value;

    // The connecting credential (SEC-2/3): its org sign-in policy decides here and on every re-auth tick.
    const actor = socket.data.actor;
    if (!actor) {
      socket.emit('shell:error', { message: 'Shell access denied: unauthenticated', connectionId });
      return;
    }

    // The access check is DB-only, reserves no concurrency slot, and the
    // session key derives from the shellId without the Sprite — so the live
    // in-memory session lookup happens HERE, before anything has resolved,
    // woken or written policy to a Sprite. A tab-back inside the detached
    // grace window is therefore decided on the strength of the access check
    // alone: milliseconds, not the seconds a sandbox resolution costs.
    const accessResult = await checkAuth({ actor, shellId });
    const existingSession = accessResult.ok ? sessionMap.getByKey(accessResult.sessionKey) : undefined;
    const plan = planConnect({ accessResult, existingSession });

    if (plan.kind === 'deny') {
      socket.emit('shell:error', { message: `Shell access denied: ${plan.reason}`, connectionId });
      return;
    }

    if (plan.kind === 'reattach') {
      // No slot to release: reattaching starts no PTY, so the access check
      // reserved none. The live session still holds the one it was created
      // with, and keeps it until it is torn down or reaped.
      // Gone already: decline rather than attach. Attaching would take the session
      // away from whoever has it (a live pane, or a pending reap) on behalf of a
      // socket that no longer exists — see `abandoned`.
      if (abandoned(connectionId)) return;
      // WAL-2 (review 5407898542 P2-3): watching a live PTY moves no money — the window moves to
      // whoever TYPES (onInput / claimTypingWindow), gated against their own cap then.
      attachToLiveSession(plan.session, connectionId, actor);
      return;
    }

    // Everything from here STARTS a PTY, and that sequence is not this
    // socket's — it is shared verbatim with a headless agent start
    // (`ensureShellSession`). What this connect contributes is the two
    // things only a socket has: the pane that will watch the result, and
    // whether that pane is still there by the time there is one.
    const outcome = await ensureShellSession(
      { sessionMap, openShell, openLocalShell, checkAuth, persistSpriteExecId, billing, createTaskHold, persistColdTail, persistOpened, recordIdleTerminal },
      {
        access: plan.access,
        target: { shellId },
        actor,
        cols,
        rows,
        viewer: { key: socketKey(connectionId), viewer: makeViewer(connectionId, actor) },
        abandoned: () => abandoned(connectionId),
        // Synchronous with the install, so `ready` cannot be overtaken by the
        // shell's own first output — see `onStarted`. This is also where the
        // creator's connection joins `activeConnectionIds`: its viewer entry and
        // socket binding went in inside the create (before `openShell`, so no
        // output could be missed), and the three tracking structures must be
        // installed in one uninterrupted, throw-free block.
        onStarted: (resumed) => {
          activeConnectionIds.add(connectionId);
          // `resumed` says whether this connect picked up an agent that was
          // ALREADY RUNNING, or started a fresh one. The client cannot infer it:
          // after a restart of THIS process the session map is empty, so a
          // connect to an agent that has been running for hours takes the create
          // path and looks exactly like a cold boot. A caller that types a
          // starting prompt into the shell has to know the difference — a
          // line plus a carriage return delivered to a live agent sitting at a
          // confirmation is destructive.
          //
          // It is a VERIFIED fact, not the row's word for it. `spriteExecId`
          // is a memory of a session that was alive once: exec sessions do not
          // survive a Sprite pause, nothing ever clears the column, and
          // `openPtyShell` attaches to the id optimistically and only discovers
          // it is dangling when the socket fails — at which point it quietly
          // launches a FRESH agent (`planReconnect`). Trusting the row would tell
          // that fresh agent's pane its prompt had already been taken, and the
          // agent would sit there having never been given its task. So we ask the
          // Sprite which sessions it actually has.
          socket.emit('shell:ready', { connectionId, resumed });
        },
      },
    );

    if (outcome.kind === 'existing') {
      // Someone else's create installed this session while we waited on it (a
      // double-mount's loser, or a racer that got there first). Same rule as the
      // reattach path above: a pane that has left must not take the session the
      // creator is watching. The creator settles its own abandonment.
      if (abandoned(connectionId)) return;
      attachToLiveSession(outcome.session, connectionId, actor);
      return;
    }

    if (outcome.kind === 'failed') {
      // `undefined` is the abandoned arm — nobody is left to tell.
      const message = connectFailureMessage(outcome);
      if (message !== undefined) socket.emit('shell:error', { message, connectionId });
      return;
    }
  }

  return {
    async onConnect(payload: unknown) {
      const validation = parseShellConnectPayload(payload);
      if (!validation.ok) {
        // Tagged like every other emit, even though the payload it is complaining
        // about is malformed. ONE socket carries every pane in the grid, and a
        // client treats an untagged event as its own — so an untagged error is
        // shown by EVERY pane. And no `?? socket.id` fallback: a connectionId is a
        // UUID the client minted, never the socket's own id, so falling back to
        // socket.id would match NO pane and the error would be swallowed in
        // silence. Left undefined it degrades to the old broadcast — every pane
        // shows it — which is worse than one pane showing it, but far better than
        // nobody seeing it at all.
        socket.emit('shell:error', {
          message: validation.error,
          connectionId: readConnectionId(payload),
        });
        return;
      }
      const connectionId = validation.value.connectionId ?? socket.id;

      // Reusing an id THIS SOCKET already has in flight does not merely confuse the
      // bookkeeping, it defeats it: the first connect's `finally` clears the abandon
      // mark the second is relying on, and the second's `setNew` displaces the first's
      // still-running session — leaving a PTY with no viewer and no armed reap, its
      // concurrency slot and billing heartbeat running for the life of the process.
      //
      // Cross-SOCKET reuse is not checked here, and must not be: these sets are this
      // socket's own, so a check against them could never have seen another socket's
      // ids anyway. That collision is prevented at the source instead, by `socketKey`
      // — a client can only ever name its own connections.
      //
      // The real client mints a fresh UUID per mount and disconnects on unmount, so
      // this never fires for honest traffic — but "the client wouldn't do that" is
      // not an invariant.
      if (activeConnectionIds.has(connectionId) || connectingConnectionIds.has(connectionId)) {
        socket.emit('shell:error', { message: 'Shell connectionId already in use', connectionId });
        return;
      }

      // Held for the WHOLE connect, not just the create: a pane can leave while the
      // access check is still running, and the attach paths below would otherwise
      // take a live pane's session away from it on behalf of a socket that is gone.
      connectingConnectionIds.add(connectionId);
      try {
        await establishConnection(validation.value, connectionId);
      } finally {
        connectingConnectionIds.delete(connectionId);
        abandonedWhileConnecting.delete(connectionId);
      }
    },

    onInput(payload: unknown) {
      // Every attached authorized viewer passes this guard — multi-viewer write
      // access is deliberately tmux-style free-for-all (issue #2093); there is
      // no driver/write-lock. The guard's job is authenticity, not exclusivity:
      // only a connection THIS socket established (and whose binding a re-auth
      // eviction has not since removed) reaches the PTY.
      const connectionId = readConnectionId(payload) ?? socket.id;
      if (!activeConnectionIds.has(connectionId)) return;
      const session = sessionMap.getBySocket(socketKey(connectionId));
      if (!session) return;
      const p = payload as { data?: string };
      if (typeof p?.data !== 'string') return;
      // Over-cap input is REFUSED, and the caller is told. Silently dropping it
      // is the worst option: a pasted block simply vanishes with no echo and no
      // error, and the user cannot tell that from a shell that ignored them.
      // Refusing rather than truncating is deliberate — half a pasted command is
      // a command nobody wrote, and the PTY would run it.
      if (Buffer.byteLength(p.data, 'utf8') > MAX_INPUT_BYTES) {
        // `recoverable`: the shell is untouched — the PTY never saw this input, so
        // the binding is still good. Without the flag the client's `handleError`
        // marks the pane DEAD and refuses to re-bind, which would turn an
        // oversized paste (a stack trace, a spec) into a permanently broken
        // terminal — strictly worse than the silent drop this replaced.
        socket.emit('shell:error', {
          message: `Input too large (limit ${MAX_INPUT_BYTES} bytes). Paste it in smaller pieces.`,
          recoverable: true,
          ...(connectionId !== socket.id ? { connectionId } : {}),
        });
        return;
      }
      // WAL-2 (review 5407898542 P2-3): THE TYPIST PAYS. Input from someone other than the
      // window's actor first moves the window to them (gated on their own cap); input queued behind
      // that claim waits for it, so keystrokes reach the PTY in the order they were typed.
      const typist = socket.data.user?.id ?? '';
      const queued = pendingInput.get(connectionId);
      if (queued || typingMovesWindow(session, typist)) {
        const data = p.data;
        const run = (queued ?? Promise.resolve()).then(async () => {
          if (sessionMap.getBySocket(socketKey(connectionId)) !== session) return;
          if (typingMovesWindow(session, typist) && !(await claimTypingWindow(session, connectionId, typist))) return;
          if (sessionMap.getBySocket(socketKey(connectionId)) !== session) return;
          writeInput(session, data);
        });
        pendingInput.set(connectionId, run);
        void run.finally(() => {
          if (pendingInput.get(connectionId) === run) pendingInput.delete(connectionId);
        });
        return;
      }
      writeInput(session, p.data);
    },

    onResize(payload: unknown) {
      // With several viewers attached the last resize wins — the PTY has one
      // geometry. Documented, not solved (issue #2093 non-goal).
      const connectionId = readConnectionId(payload) ?? socket.id;
      if (!activeConnectionIds.has(connectionId)) return;
      const session = sessionMap.getBySocket(socketKey(connectionId));
      if (!session) return;
      const p = payload as { cols?: number; rows?: number };
      if (typeof p?.cols === 'number' && typeof p?.rows === 'number' && Number.isFinite(p.cols) && Number.isFinite(p.rows)) {
        const { cols, rows } = clampShellDimensions({ cols: p.cols, rows: p.rows });
        session.command.resize(cols, rows);
      }
    },

    onDisconnect(payload?: unknown) {
      const explicitConnectionId = readConnectionId(payload);
      if (explicitConnectionId !== undefined) {
        // One pane explicitly closed — leave this socket's OTHER connections
        // (other live panes) untouched. Only a connectionId THIS socket itself
        // registered via a successful, authorized `onConnect` is honored — the
        // session map is one shared, server-wide instance (every socket's
        // sessions live in it), so a connectionId a client merely CLAIMS
        // (rather than one this socket actually established) must never be
        // trusted to reach another socket's PTY.
        if (activeConnectionIds.has(explicitConnectionId)) {
          disconnectConnection(explicitConnectionId);
        } else if (connectingConnectionIds.has(explicitConnectionId)) {
          // It has not bound a session yet. Remember, and tear it down the moment it does.
          abandonedWhileConnecting.add(explicitConnectionId);
        }
        return;
      }
      // The socket itself disconnected (tab closed/reloaded, network drop) —
      // every connection this socket had open loses its viewer at once.
      for (const connectionId of [...activeConnectionIds]) {
        disconnectConnection(connectionId);
      }
      // Including the ones still mid-connect: the tab is gone, and whatever they
      // bind — a PTY they create, or one they join — must not be left with no viewer.
      for (const connectionId of connectingConnectionIds) {
        abandonedWhileConnecting.add(connectionId);
      }
    },
  };
}
