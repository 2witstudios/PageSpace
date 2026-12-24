/**
 * The LOCAL terminal proxy (M2) — the signed HTTP hop between `apps/realtime`,
 * which owns every terminal pane (session map, scrollback, viewers, reap), and
 * `apps/web`, which holds the one thing realtime cannot: the owner's machine's
 * bridge socket. Declared once, imported by both sides, for the reason
 * `shells-contract.ts` gives: a route or a body two apps must agree on is a
 * shape, and a shape declared twice drifts.
 *
 * - `open` is ONE long response: the server answers `text/event-stream` and the
 *   terminal's whole life rides it — `pending` (the owner must approve), then
 *   `opened`, any number of `data`, and a final `exit`. One response means the
 *   channel lives on exactly the web instance that holds the machine's socket,
 *   with nothing to look up between requests.
 * - `input` / `resize` / `kill` address that terminal by its session id.
 *
 * Every request carries `x-broadcast-signature` (HMAC over the raw body,
 * `REALTIME_BROADCAST_SECRET`, symmetric) — it authenticates the realtime
 * SERVICE, never a person: the web side re-runs the local-env gate for the
 * actor the signed body names before anything is sent to a machine.
 *
 * A web instance that does not hold the env's socket answers with
 * `fly-replay: instance=<holder>` (see `drive_env_local.holderInstanceId`) and
 * the platform re-sends the request to the one that does. Elsewhere (a single
 * web instance) there is nothing to replay to and the answer is `not_connected`.
 */
import { z } from 'zod';

export const LOCAL_PTY_ROUTES = {
  open: '/api/internal/env-bridge/pty/open',
  input: '/api/internal/env-bridge/pty/input',
  resize: '/api/internal/env-bridge/pty/resize',
  kill: '/api/internal/env-bridge/pty/kill',
} as const;

/** The verified sign-in evidence of the person whose terminal this is, carried exactly as realtime holds it. */
const authenticationSchema = z
  .object({
    authenticatedAtMs: z.number().int().nonnegative(),
    assurance: z.enum(['single_factor', 'user_verified_passkey']),
  })
  .nullable();

export const localPtyActorSchema = z.object({ userId: z.string().min(1), authentication: authenticationSchema });

/** Terminal dimensions, bounded like the daemon bounds them. */
const cols = z.number().int().min(1).max(1_000);
const rows = z.number().int().min(1).max(500);

export const localPtyOpenRequestSchema = z.object({
  envId: z.string().min(1),
  /** The agent workspace (session) the terminal belongs to; the grant's principal session. */
  workspaceId: z.string().min(1),
  /** The pane's shell row; the grant's principal conversation, so the machine's audit says which terminal. */
  shellId: z.string().min(1),
  actor: localPtyActorSchema,
  assistantConversationId: z.string().min(1).optional(),
  cols,
  rows,
  command: z.string().min(1).optional(),
  args: z.array(z.string()).max(64).optional(),
});

export const localPtyInputRequestSchema = z.object({
  envId: z.string().min(1),
  sessionId: z.string().min(1),
  /** Raw keystrokes, base64. Chunked to the bridge's frame cap by the web side. */
  dataB64: z.string(),
});

export const localPtyResizeRequestSchema = z.object({ envId: z.string().min(1), sessionId: z.string().min(1), cols, rows });

export const localPtyKillRequestSchema = z.object({
  envId: z.string().min(1),
  sessionId: z.string().min(1),
  signal: z.enum(['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGKILL']).optional(),
});

/** One server-sent event on the `open` stream (the SSE `data:` line is this, as JSON). */
export const localPtyEventSchema = z.discriminatedUnion('type', [
  /** The owner must approve this terminal; it opens (or ends) when they answer. */
  z.object({ type: z.literal('pending'), challengeId: z.string().min(1), expiresAt: z.number().int() }),
  /** `approved`: the owner was asked about this terminal and allowed it. Absent: not known to be. */
  z.object({ type: z.literal('opened'), sessionId: z.string().min(1), approved: z.boolean().optional() }),
  z.object({ type: z.literal('data'), dataB64: z.string() }),
  /** `code` is the shell's exit status; `null` when the terminal ended for another reason (`reason` says which). */
  z.object({ type: z.literal('exit'), code: z.number().int().nullable(), reason: z.string() }),
]);
export type LocalPtyEvent = z.infer<typeof localPtyEventSchema>;

/**
 * Why a local terminal could not open or ended — the closed set realtime turns
 * into a sentence for the person at the pane.
 */
export const LOCAL_PTY_END_REASONS = [
  'exited',
  'not_connected',
  'disconnected',
  'paused',
  'revoked',
  'denied',
  'desktop_permission_denied',
  'declined',
  'approval_expired',
  'approval_unavailable',
  /**
   * The machine answered `approval_unproven`: the software on it predates
   * one-click approvals and still requires a passkey proof, so it could not
   * use the click (ADR 0010). Kept apart from `approval_unavailable` because
   * the advice differs — update PageSpace on that computer — and a deployment
   * that has not updated realtime yet reads it as its default sentence.
   */
  'approval_unproven',
  'unsupported',
  'channel_error',
  'closed',
  /** The stream reading the terminal fell too far behind its output, and the web instance stopped holding it. */
  'stalled',
  'error',
] as const;
export type LocalPtyEndReason = (typeof LOCAL_PTY_END_REASONS)[number];
