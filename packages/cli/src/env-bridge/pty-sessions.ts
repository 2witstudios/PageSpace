/**
 * The daemon's live terminals (M2) — the session table between the dispatcher
 * (which decides whether a terminal may open at all) and the PTY runner (which
 * starts one). Nothing here decides policy: a session exists only because
 * `decideExecution` returned `allow` for a verified `grant_pty_open`.
 *
 * Per session it holds the channel ([D-2], `pty-channel.ts` in the core): the
 * keys derived from this machine's ephemeral X25519 key and the server's —
 * the latter taken from the SIGNED grant — and the strict sequence in each
 * direction. Every outbound frame is sealed; every inbound frame is accepted
 * only if its MAC verifies and its `seq` is exactly the next one. A frame for
 * a session this daemon does not hold is dropped and audited; a frame for a
 * session it does hold that fails the channel check ENDS that session — a
 * forged keystroke is not something to skip past, and a gap in a terminal
 * stream cannot be repaired.
 *
 * Output is pushed as it arrives (the socket's `push`, late-bound because the
 * connection is built after the dispatcher), in chunks no larger than
 * `MAX_PTY_CHUNK_BYTES`. Nothing is pushed before the `pty_opened` reply is on
 * the wire: `open` returns a `start` the caller runs only after sending it.
 *
 * A terminal dies with the socket it was opened on (`killAll` from the
 * connection's close), on Stop and on revoke: the server's half of the channel
 * lives in the web process that held that socket, so a terminal outliving it
 * would be a shell nobody can authenticate to.
 */
import { acceptPtyFrame, derivePtyChannelKeys, MAX_PTY_CHUNK_BYTES, openPtyChannel, sealNextPtyFrame, type Frame, type Grant, type HkdfSha256, type HmacSha256, type NormalizedRequest, type PtyChannelState, type PtyKillSignal, type PtyStreamFrame } from './lib-core.js';
import type { AuditLog } from './audit-log.js';
import type { EphemeralX25519 } from './crypto.js';
import type { PtyProcess, PtyRunner } from './pty-runner.js';

/** Flow control on the bridge socket's send queue: pause terminals above HIGH, resume them below LOW, checking every POLL. */
export const PTY_BACKLOG_HIGH_BYTES = 1024 * 1024;
export const PTY_BACKLOG_LOW_BYTES = 256 * 1024;
export const PTY_BACKLOG_POLL_MS = 50;

/** Terminal sizes beyond these are refused as nonsense rather than handed to the PTY. */
export const MAX_PTY_COLS = 1_000;
export const MAX_PTY_ROWS = 500;

export interface PtySessionsDeps {
  readonly runner: PtyRunner;
  readonly hkdf: HkdfSha256;
  readonly hmac: HmacSha256;
  readonly newEphemeral: () => EphemeralX25519;
  readonly newSessionId: () => string;
  /** Push a frame on the live socket (dropped if there is none). */
  readonly push: (frame: Frame) => void;
  /**
   * Bytes queued on the live socket and not yet sent. Output is read from a
   * terminal only while this is under `PTY_BACKLOG_HIGH_BYTES`: a shell that
   * prints faster than the uplink carries is paused (no frame is dropped —
   * that would break the channel's strict sequence) instead of growing the
   * daemon's send queue without bound. One known edge, node-pty's, not ours: a
   * process that EXITS while paused can lose output still unread in the PTY,
   * because node-pty closes its socket shortly after the child exits. An
   * interactive shell is unaffected (it outlives the commands it runs); a
   * one-shot `command` that floods a slow uplink and exits can lose its tail.
   */
  readonly backlog: () => number;
  readonly audit: AuditLog;
  readonly log: (line: string) => void;
}

export type PtyOpenOutcome =
  | { readonly ok: true; readonly sessionId: string; readonly ephPub: string; readonly start: () => void; readonly abort: () => void }
  | { readonly ok: false; readonly reason: 'bad_key_exchange' | 'bad_size' };

type InboundPtyFrame = Extract<PtyStreamFrame, { type: 'pty_input' | 'pty_resize' | 'pty_kill' }>;

export interface PtySessions {
  open(input: { readonly grant: Grant; readonly request: NormalizedRequest; readonly cols: number; readonly rows: number; readonly serverEphPub: string }): PtyOpenOutcome;
  /** An inbound stream frame. @returns why it was dropped, or `null` when it was applied. */
  handle(frame: InboundPtyFrame): Promise<string | null>;
  /** End every terminal (Stop, revoke, socket loss, shutdown). @returns how many. */
  killAll(): number;
  liveCount(): number;
}

interface Session {
  readonly grant: Grant;
  channel: PtyChannelState;
  process: PtyProcess | null;
  ended: boolean;
  /** A frame failed the channel check: the shell is being killed and takes no more input. */
  refused: boolean;
  /** Set while output reading is paused for the socket to drain: the timer that resumes it. */
  drain: ReturnType<typeof setInterval> | null;
}

const sizeOk = (cols: number, rows: number) => Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0 && cols <= MAX_PTY_COLS && rows <= MAX_PTY_ROWS;

export function createPtySessions(deps: PtySessionsDeps): PtySessions {
  const sessions = new Map<string, Session>();

  const emit = (session: Session, body: Parameters<typeof sealNextPtyFrame>[1]) => {
    const sealed = sealNextPtyFrame(session.channel, body, deps.hmac);
    session.channel = sealed.state;
    deps.push(sealed.frame);
  };

  const stopDrain = (session: Session) => {
    if (session.drain !== null) clearInterval(session.drain);
    session.drain = null;
  };

  /** Pause this terminal's output until the socket's send queue is back under the low-water mark. */
  const throttle = (session: Session, proc: PtyProcess) => {
    if (session.drain !== null || deps.backlog() <= PTY_BACKLOG_HIGH_BYTES) return;
    proc.pause();
    session.drain = setInterval(() => {
      if (session.ended) {
        stopDrain(session);
        return;
      }
      if (deps.backlog() >= PTY_BACKLOG_LOW_BYTES) return;
      stopDrain(session);
      proc.resume();
    }, PTY_BACKLOG_POLL_MS);
    if (typeof session.drain === 'object' && session.drain !== null && 'unref' in session.drain) session.drain.unref();
  };

  const finish = (sessionId: string, session: Session, code: number) => {
    if (session.ended) return;
    session.ended = true;
    stopDrain(session);
    sessions.delete(sessionId);
    emit(session, { type: 'pty_exit', code });
    void deps.audit.record({ grantId: session.grant.grantId, principal: session.grant.principal, op: 'pty_open', verdict: `pty_exit:${sessionId}:${code}`, argsHash: session.grant.argsHash, exitCode: code });
  };

  return {
    liveCount: () => sessions.size,

    open({ grant, request, cols, rows, serverEphPub }) {
      if (!sizeOk(cols, rows)) return { ok: false, reason: 'bad_size' };
      const sessionId = deps.newSessionId();
      const ephemeral = deps.newEphemeral();
      const shared = ephemeral.agree(serverEphPub);
      const keys = shared === null ? null : derivePtyChannelKeys({ grantId: grant.grantId, sessionId, serverEphPub, machineEphPub: ephemeral.publicKeyB64, sharedSecret: shared, hkdf: deps.hkdf });
      if (keys === null) return { ok: false, reason: 'bad_key_exchange' };
      const session: Session = { grant, channel: openPtyChannel({ sessionId, keys, sends: 'machine_to_server' }), process: null, ended: false, refused: false, drain: null };
      sessions.set(sessionId, session);
      return {
        ok: true,
        sessionId,
        ephPub: ephemeral.publicKeyB64,
        abort: () => {
          session.ended = true;
          stopDrain(session);
          sessions.delete(sessionId);
        },
        start: () => {
          if (session.ended) return;
          let proc: PtyProcess;
          try {
            proc = deps.runner.start(request, { cols, rows });
          } catch (error) {
            deps.log(`terminal ${sessionId} failed to start: ${error instanceof Error ? error.message : String(error)}`);
            finish(sessionId, session, 126);
            return;
          }
          session.process = proc;
          proc.onData((chunk) => {
            if (session.ended) return;
            for (let offset = 0; offset < chunk.length; offset += MAX_PTY_CHUNK_BYTES) {
              emit(session, { type: 'pty_data', dataB64: chunk.subarray(offset, offset + MAX_PTY_CHUNK_BYTES).toString('base64') });
            }
            throttle(session, proc);
          });
          proc.onExit((code) => finish(sessionId, session, code));
        },
      };
    },

    async handle(frame) {
      const session = sessions.get(frame.sessionId);
      if (session === undefined) {
        await deps.audit.record({ grantId: null, principal: null, op: frame.type, verdict: 'dropped:pty_unknown_session', argsHash: null, exitCode: null });
        return 'pty_unknown_session';
      }
      if (session.refused) return 'pty_session_refused';
      const accepted = acceptPtyFrame(session.channel, frame, deps.hmac);
      if (!accepted.verdict.ok) {
        // Not skippable: a forged or out-of-place frame ends the terminal. The session is closed to input
        // and the shell killed BEFORE the audit is awaited — the socket runs frame handlers concurrently,
        // so a frame arriving during that await must find the terminal already shut. The shell's exit is
        // still reported, sealed, by `finish`.
        const reason = `pty_${accepted.verdict.reason}`;
        session.refused = true;
        session.process?.kill('SIGKILL');
        if (session.process === null) finish(frame.sessionId, session, 255);
        await deps.audit.record({ grantId: session.grant.grantId, principal: session.grant.principal, op: frame.type, verdict: `dropped:${reason}:${frame.sessionId}`, argsHash: session.grant.argsHash, exitCode: null });
        return reason;
      }
      session.channel = accepted.state;
      const proc = session.process;
      if (proc === null) return 'pty_not_started';
      switch (frame.type) {
        case 'pty_input':
          proc.write(Buffer.from(frame.dataB64, 'base64'));
          return null;
        case 'pty_resize':
          if (!sizeOk(frame.cols, frame.rows)) return 'pty_bad_size';
          proc.resize(frame.cols, frame.rows);
          return null;
        case 'pty_kill': {
          const signal: PtyKillSignal = frame.signal ?? 'SIGHUP';
          proc.kill(signal);
          return null;
        }
        default:
          return 'pty_unsupported_frame';
      }
    },

    killAll() {
      let killed = 0;
      for (const [sessionId, session] of [...sessions]) {
        // Closed to input at once (LEN-20): a shell slow to die after the kill must not take another keystroke.
        session.refused = true;
        if (session.process !== null) {
          session.process.kill('SIGKILL');
          killed += 1;
        } else {
          finish(sessionId, session, 255);
        }
      }
      return killed;
    },
  };
}
