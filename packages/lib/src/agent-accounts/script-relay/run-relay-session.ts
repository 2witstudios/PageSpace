/**
 * `runRelaySession` — the server side of one relayed `bash` run (ADR 0012).
 *
 * It reads the guest's frames from the exec channel the server opened,
 * collects the command's output, and answers each request frame: first
 * `decideRelayRequest` (shape, declared account, budget), then the injected
 * `forward`, which the web process wires to the account authority with the
 * SAME caller `http_request` uses. The answer is written back on the channel.
 * No credential is ever an input or an output here: `forward` returns the
 * plane's filtered `http_request` result.
 *
 * Every guest byte is hostile (T9): unparseable lines are kept as output,
 * a line over the cap kills the run, at most `maxInFlight` requests are
 * forwarded at once (T11), and the run ends at `timeoutMs` whatever the guest
 * does. I/O is injected, so this module is tested with a fake channel and with
 * the real stub under a local `python3`.
 */
import type { HttpRequestToolResult } from '../to-http-request-tool-result';
import type { DuplexExec } from '../../services/sandbox/sandbox-client/types';
import { createLineSplitter, encodeHostResponse, parseGuestFrame, RELAY_MAX_FRAME_BYTES } from './relay-frames';
import { decideRelayRequest, RELAY_MAX_REQUESTS_PER_RUN, type RelayRequest, type RelayRequestRefusal } from './decide-relay-request';

export { RELAY_MAX_FRAME_BYTES };

/**
 * Request frames (accepted or refused) one run may send. Above the 300-request cap so a script
 * that overruns it still hears relay_limit_reached for a while; past this, the run is ended.
 */
export const RELAY_MAX_REQUEST_FRAMES = 2 * RELAY_MAX_REQUESTS_PER_RUN;

export type { DuplexExec };

export const RELAY_MAX_IN_FLIGHT = 4;

/** How long a guest that reported its exit may take to leave. */
export const RELAY_EXIT_GRACE_MS = 3_000;

/** One request as the run reports it: what was asked and how it ended — never a body. */
export type RelayRequestRecord = {
  readonly accountId: string | null;
  readonly method: string | null;
  readonly url: string | null;
  readonly result: HttpRequestToolResult | RelayRefusalResult;
};

export type RelayRefusalResult = { readonly ok: false; readonly accountId: string | null; readonly error: RelayRequestRefusal; readonly message: string };

export type RelaySessionOutcome = 'exited' | 'timeout' | 'protocol_violation' | 'transport_error';

export type RelaySessionResult = {
  readonly outcome: RelaySessionOutcome;
  /** The command's exit code; null unless `outcome` is `exited`. */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly requests: readonly RelayRequestRecord[];
  /** True when the guest never spoke the protocol (e.g. no python3): the command did not run under the relay. */
  readonly relayNeverStarted: boolean;
};

const REFUSAL_MESSAGES: Readonly<Record<RelayRequestRefusal, string>> = {
  relay_bad_request: 'The request must be JSON with accountId, method, url and optional headers and body, exactly as for http_request.',
  relay_account_not_declared: 'This account was not named in the bash call’s accounts list; add it there to use it from this script.',
  relay_limit_reached: 'This run has used its request limit; nothing more was sent. Split the work across runs.',
};

/** The longest a relay window may stay open, whatever the caller asks (ADR 0012 limits: ≤ 200 s, the bash maximum). */
export const RELAY_MAX_WINDOW_MS = 200_000;

/** Clamp the requested window to [1 ms, RELAY_MAX_WINDOW_MS]; a non-finite value gets the maximum. */
export function relayWindowMs(requestedMs: number): number {
  if (!(requestedMs <= RELAY_MAX_WINDOW_MS)) return RELAY_MAX_WINDOW_MS; // also NaN and +Infinity
  if (requestedMs < 1) return 1;
  return Math.trunc(requestedMs);
}

export function runRelaySession({
  exec,
  declaredAccountIds,
  forward,
  timeoutMs,
  maxOutputBytes,
  maxInFlight = RELAY_MAX_IN_FLIGHT,
  maxFrameBytes = RELAY_MAX_FRAME_BYTES,
}: {
  readonly exec: DuplexExec;
  readonly declaredAccountIds: readonly string[];
  readonly forward: (request: RelayRequest) => Promise<HttpRequestToolResult>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly maxInFlight?: number;
  readonly maxFrameBytes?: number;
}): Promise<RelaySessionResult> {
  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let truncated = false;
    let spokeProtocol = false;
    let accepted = 0;
    let requestFrames = 0;
    const records: RelayRequestRecord[] = [];
    const queue: Array<{ readonly id: number; readonly request: RelayRequest }> = [];
    const inFlight = new Set<Promise<void>>();
    let finishing = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const keep = (into: Buffer[], data: Buffer) => {
      if (data.length === 0) return; // an empty chunk adds nothing; never retain it (T11)
      const room = maxOutputBytes - outputBytes;
      if (room <= 0) {
        truncated = truncated || data.length > 0;
        return;
      }
      const kept = data.length > room ? data.subarray(0, room) : data;
      if (kept.length < data.length) truncated = true;
      into.push(kept);
      outputBytes += kept.length;
    };

    const answer = (id: number, body: unknown) => {
      if (finishing) return;
      try {
        exec.write(encodeHostResponse({ id, body: JSON.stringify(body) }));
      } catch {
        // The channel is gone; the stub times the request out and the run ends on its own.
      }
    };

    const pump = () => {
      while (inFlight.size < maxInFlight && queue.length > 0) {
        const { id, request } = queue.shift()!;
        const record: { accountId: string; method: string; url: string; result: RelayRequestRecord['result'] | null } = {
          accountId: request.accountId,
          method: request.method,
          url: request.url,
          result: null,
        };
        const task = forward(request)
          .catch((): HttpRequestToolResult => ({ ok: false, accountId: request.accountId, error: 'plane_unavailable', message: 'The credential service is unavailable; nothing was sent. You may try again later.' }))
          .then((result) => {
            records.push({ ...record, result });
            answer(id, result);
          })
          .finally(() => {
            inFlight.delete(task);
            pump();
          });
        inFlight.add(task);
      }
    };

    const finish = async (outcome: RelaySessionOutcome, exitCode: number | null) => {
      if (finishing) return;
      finishing = true;
      clearTimeout(timer);
      const kill = () => {
        try {
          exec.kill();
        } catch {
          // Already gone.
        }
      };
      // A guest that says it has finished gets a moment to leave by itself, because a kill also ends the programs its
      // command left in the background. One that only said so is ended then. Nothing it sends is read meanwhile.
      if (outcome === 'exited') setTimeout(kill, RELAY_EXIT_GRACE_MS).unref();
      else kill();
      // Requests already handed to the plane may have run: wait for their outcome so the run reports them.
      queue.length = 0;
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
      resolve({
        outcome,
        exitCode,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        truncated,
        requests: records,
        relayNeverStarted: !spokeProtocol,
      });
    };

    const onLine = (line: string) => {
      // Once the run is finishing nothing more is processed: no late request reaches the plane
      // after the run (and its summary) has closed.
      if (finishing) return;
      const frame = parseGuestFrame(line);
      switch (frame.kind) {
        case 'out':
          spokeProtocol = true;
          return keep(stdout, frame.data);
        case 'err':
          spokeProtocol = true;
          return keep(stderr, frame.data);
        case 'exit':
          spokeProtocol = true;
          void finish('exited', frame.code);
          return;
        case 'req': {
          spokeProtocol = true;
          // Every request frame counts, refused or not, so records stay bounded (T11).
          requestFrames += 1;
          if (requestFrames > RELAY_MAX_REQUEST_FRAMES) {
            void finish('protocol_violation', null);
            return;
          }
          const verdict = decideRelayRequest({ body: frame.body, declaredAccountIds, requestsSoFar: accepted });
          if (!verdict.ok) {
            const refusal: RelayRefusalResult = { ok: false, accountId: verdict.accountId, error: verdict.reason, message: REFUSAL_MESSAGES[verdict.reason] };
            records.push({ accountId: verdict.accountId, method: null, url: null, result: refusal });
            answer(frame.id, refusal);
            return;
          }
          accepted += 1;
          queue.push({ id: frame.id, request: verdict.request });
          pump();
          return;
        }
        case 'noise':
          return keep(stdout, Buffer.from(`${frame.text}\n`, 'utf8'));
      }
    };

    const splitter = createLineSplitter({ maxLineBytes: maxFrameBytes });
    exec.onStdout((chunk) => {
      if (finishing) return;
      for (const line of splitter.push(chunk)) {
        if (!line.ok) {
          void finish('protocol_violation', null);
          return;
        }
        onLine(line.line);
      }
    });
    // The stub's own stderr (a Python traceback, "python3: not found"): output, never frames.
    exec.onStderr((chunk) => {
      if (!finishing) keep(stderr, chunk);
    });
    exec.onExit((code) => {
      // A trailing partial line (a stub killed mid-write) is still output.
      for (const line of splitter.flush()) if (line.ok) onLine(line.line);
      void finish('exited', code);
    });
    exec.onError(() => {
      void finish('transport_error', null);
    });
    const windowMs = relayWindowMs(timeoutMs);
    // Explicit bound at the sink (T11): the window can never exceed the bash maximum.
    if (windowMs > RELAY_MAX_WINDOW_MS) throw new Error('relay window out of bounds');
    timer = setTimeout(() => {
      void finish('timeout', null);
    }, windowMs);
  });
}
