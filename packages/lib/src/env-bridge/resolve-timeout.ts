/**
 * Timeouts for a granted request, resolved purely.
 *
 * The desktop MCP bridge's request correlator defaults to 30 s, which is fine
 * for a tool lookup and fatal for the bridge: agent commands routinely run for
 * minutes, and a PTY is open for as long as the terminal is. This resolver is
 * the single place those numbers come from, so the correlator can never fall
 * back to a fixed default for an exec or a PTY:
 *
 * - `exec` / `fs_*`: the command's own timeout (or the documented default when
 *   absent or bogus — never 0/NaN, which `child_process` treats as disabled),
 *   and a correlator deadline of that plus a margin for transport.
 * - `pty_open`: the grant is answered by `pty_opened` (or a refusal), so the
 *   correlator waits only for the OPEN handshake — bounded by the grant's own
 *   lifetime, since an owner prompted at the machine has until `exp` to answer.
 *   The CHANNEL it opens is not a correlated request at all (`pty-channel.ts`):
 *   it lives until either end closes it or its socket goes.
 */
import type { GrantOp } from './grant';

export interface TimeoutDefaults {
  /** Exec/fs timeout when the request carries none (or a bogus one). */
  readonly execTimeoutMs: number;
  /** Transport slack added on top of the exec timeout for the correlator. */
  readonly correlatorMarginMs: number;
  /** Bound on the pty_open handshake (open → `pty_opened`), prompt included; the channel it opens is not correlated. */
  readonly ptyOpenHandshakeMs: number;
}

export const DEFAULT_TIMEOUT_DEFAULTS: TimeoutDefaults = {
  execTimeoutMs: 120_000,
  correlatorMarginMs: 5_000,
  // GRANT_MAX_TTL_MS: an owner asked at the machine may answer until the grant expires.
  ptyOpenHandshakeMs: 60_000,
};

export interface TimeoutRequest {
  readonly op: GrantOp;
  readonly timeoutMs?: number;
}

export interface ResolvedTimeouts {
  readonly execTimeoutMs: number;
  readonly correlatorTimeoutMs: number | 'unbounded';
}

const isPositiveInt = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0;

/** @returns the exec deadline and the correlator deadline (for `pty_open`, the open handshake plus margin). */
export function resolveTimeout(request: TimeoutRequest, defaults: TimeoutDefaults = DEFAULT_TIMEOUT_DEFAULTS): ResolvedTimeouts {
  if (request.op === 'pty_open') return { execTimeoutMs: defaults.ptyOpenHandshakeMs, correlatorTimeoutMs: defaults.ptyOpenHandshakeMs + defaults.correlatorMarginMs };
  const execTimeoutMs = isPositiveInt(request.timeoutMs) ? request.timeoutMs : defaults.execTimeoutMs;
  return { execTimeoutMs, correlatorTimeoutMs: execTimeoutMs + defaults.correlatorMarginMs };
}
