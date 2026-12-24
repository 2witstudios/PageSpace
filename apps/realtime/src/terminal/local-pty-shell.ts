/**
 * A terminal on a LOCAL environment — the owner's own machine (M2) — behind
 * the same `PtyShell` interface every Sprite shell implements, so the session
 * map, scrollback, multi-viewer fan-out, re-auth tick and idle reap all work
 * on it unchanged.
 *
 * The machine's bridge socket terminates in a WEB process, not here, so this
 * is a client of the signed proxy (`LOCAL_PTY_ROUTES`):
 *
 * - `open` is one long `text/event-stream` response carrying the terminal's
 *   whole life: `pending` (the owner must approve), `opened`, `data`…, `exit`;
 * - keystrokes, resizes and kills are small signed POSTs addressed by the
 *   session id `opened` named. Keystrokes are SERIALIZED — one request in
 *   flight, the rest coalesced behind it — because HTTP requests do not keep
 *   the order a terminal needs.
 *
 * Nothing here authorizes anything: the web instance re-runs the local-env
 * gate for the person this terminal is for before it signs a grant, and the
 * machine applies its owner's policy after that.
 */
import { StringDecoder } from 'node:string_decoder';
import { createSignedBroadcastHeaders } from '@pagespace/lib/auth/broadcast-auth';
import { LOCAL_PTY_ROUTES, localPtyEventSchema, type LocalPtyEndReason, type LocalPtyEvent } from '@pagespace/lib/agent-workspaces/local-pty-contract';
import type { VerifiedAuthentication } from '@pagespace/lib/auth/authentication-evidence';
import { DESKTOP_PERMISSION_GUIDANCE } from '@pagespace/lib/env-bridge/desktop-pairing';
import type { PtyShell, TeardownTrigger } from './sprites-shell';
import type { ShellApproval } from './terminal-session-map';

export type OpenLocalPtyShellArgs = {
  envId: string;
  workspaceId: string;
  shellId: string;
  assistantConversationId?: string;
  /** Hang the terminal up unless its owner approved it: an assistant opened it where its commands wait for that. */
  requireApproval?: boolean;
  /** Who this terminal is for — re-gated by the web instance before anything is signed. */
  actor: { userId: string; authentication: VerifiedAuthentication | null };
  cols: number;
  rows: number;
  /** Absent: the owner's login shell. */
  command?: string;
  args?: string[];
  onOutput(data: string): void;
  onExit(exitCode: number): void;
  /** The machine is waiting for its owner to approve this terminal (`null`: no longer). */
  onApproval?(approval: ShellApproval | null): void;
  /** The machine opened the terminal. Called before any held keystroke is sent. */
  onOpened?(info: { approved: boolean }): void;
};

export type OpenLocalShellFn = (args: OpenLocalPtyShellArgs) => PtyShell;

export type LocalPtyClientDeps = {
  /** The web app's base URL (`WEB_APP_URL`). Unset ⇒ every local terminal fails to open, said plainly. */
  webUrl: string | undefined;
  fetchFn?: typeof fetch;
  /** The signed headers for a body (the production signer also sets `Content-Type`). */
  signHeaders?: (body: string) => Record<string, string>;
  log?: (message: string, meta?: Record<string, unknown>) => void;
};

/** How long a keystroke/resize/kill POST may take before it is abandoned. */
const CONTROL_TIMEOUT_MS = 15_000;

/**
 * The most raw input bytes one input POST carries. The web route caps a body
 * at 512 KiB; base64 makes these 256 KiB about 342 KiB, leaving the JSON
 * envelope ample room. A paste typed while a POST was in flight coalesces
 * behind it and can be far larger than that — it goes in several requests.
 */
export const MAX_INPUT_BYTES_PER_REQUEST = 256 * 1024;

/**
 * Split `text` into the first request's bytes and the rest, at most `max`
 * bytes, never cutting a UTF-8 character in half (a cut inside one would turn
 * both halves into replacement characters).
 */
export function takeInputChunk(text: string, max: number): { chunk: Buffer; rest: string } {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= max) return { chunk: bytes, rest: '' };
  let cut = max;
  // Back off continuation bytes (10xxxxxx) to the start of the character the cut fell in.
  while (cut > 0 && (bytes[cut]! & 0xc0) === 0x80) cut -= 1;
  return { chunk: bytes.subarray(0, cut), rest: bytes.subarray(cut).toString('utf8') };
}

/** The sentence a person at the pane reads for each way a local terminal ends without exiting. */
export function localPtyEndMessage(reason: LocalPtyEndReason | string): string | undefined {
  switch (reason) {
    case 'exited':
    case 'closed':
      return undefined;
    case 'not_connected':
      return 'Your computer is not connected. Run "pagespace env connect" on it, then open a new terminal.';
    case 'disconnected':
      return 'The connection to your computer was lost.';
    case 'paused':
      return 'This environment is stopped. Resume it in its settings to open terminals.';
    case 'revoked':
      return 'This computer\'s enrollment was revoked.';
    case 'declined':
      return 'The terminal was not approved.';
    case 'approval_required':
      return 'This terminal opened without its owner being asked, so it was closed.';
    case 'approval_expired':
      return 'The terminal was not approved in time.';
    case 'approval_unavailable':
      // The daemon has nowhere to ask: no terminal of its own and no chat question. Approving in the chat is one click, with no passkey (ADR 0010).
      return 'Your computer has no way to ask you to approve this terminal. Run "pagespace env connect" on it in a terminal you can answer, then open a new terminal.';
    case 'approval_unproven':
      // Only software that predates one-click approvals answers this. Nothing ran and the question stands; the fix is the software on that computer.
      return 'This computer is running a version of PageSpace that predates one-click approvals, so it cannot use this approval. Update PageSpace on that computer. Until then, the request can only be approved where that software asks for it: in the terminal running "pagespace env connect", if it has one.';
    case 'unsupported':
      // What a computer may do is its access level (ADR 0011); there is no "Terminal" operation to allow any more.
      return 'Terminals are not available on this computer: update the PageSpace CLI on it ("pagespace env connect" must report terminals as supported).';
    case 'desktop_permission_denied':
      // Only a Desktop build from before access levels answers this: it still enforces the three switches its owner chose then.
      return `An older PageSpace Desktop has terminals turned off for this computer. ${DESKTOP_PERMISSION_GUIDANCE}`;
    case 'denied':
      // The computer's access level does not allow terminals (Files only), an exception cuts this assistant off, or the person is not the computer's owner. All are the owner's to change.
      return 'Terminals are not allowed for this assistant on this computer, or you are not the computer’s owner. The owner can change that in the environment’s settings: choose Ask me or Full access for the computer, or remove the assistant’s No access exception.';
    case 'channel_error':
      return 'The terminal stream failed an integrity check and was closed.';
    case 'stalled':
      return 'The terminal produced output faster than it could be delivered, and was closed.';
    default:
      return 'The terminal could not be opened.';
  }
}

/** The local command a shell row launches: its override, else the agent type's — and for a plain shell, the owner's own login shell (no command). */
export function localLaunch(input: { command: string; args: string[]; commandOverride: string | null }): { command?: string; args?: string[] } {
  if (input.commandOverride) return { command: 'sh', args: ['-c', input.commandOverride] };
  if (input.command === 'shell') return {};
  return { command: input.command, args: input.args };
}

export function createLocalPtyShellOpener(deps: LocalPtyClientDeps): OpenLocalShellFn {
  const fetchFn = deps.fetchFn ?? fetch;
  // Resolved per request, not at construction: the opener is built at process start, the signer is only needed when a terminal opens.
  const signHeaders = (body: string) => (deps.signHeaders ?? createSignedBroadcastHeaders)(body);
  const log = deps.log ?? (() => undefined);

  return (args) => {
    const decoder = new StringDecoder('utf8');
    const abort = new AbortController();
    let sessionId: string | null = null;
    let killed = false;
    let exited = false;
    let pendingInput = '';
    let inputInFlight = false;
    let pendingSize: { cols: number; rows: number } | null = null;

    const post = async (path: string, payload: unknown, signal?: AbortSignal): Promise<Response> => {
      const body = JSON.stringify(payload);
      return fetchFn(`${deps.webUrl}${path}`, { method: 'POST', headers: signHeaders(body), body, ...(signal !== undefined && { signal }) });
    };

    const finish = (code: number, reason: LocalPtyEndReason | string) => {
      if (exited) return;
      exited = true;
      args.onApproval?.(null);
      if (killed) return; // the handler ended this session itself; nobody is listening for an exit
      const tail = decoder.end();
      if (tail.length > 0) args.onOutput(tail);
      const message = localPtyEndMessage(reason);
      if (message !== undefined) args.onOutput(`\r\n\x1b[33m${message}\x1b[0m\r\n`);
      args.onExit(code);
    };

    const flushInput = () => {
      if (inputInFlight || sessionId === null || pendingInput.length === 0 || exited) return;
      const { chunk, rest } = takeInputChunk(pendingInput, MAX_INPUT_BYTES_PER_REQUEST);
      // Whatever does not fit stays queued, ahead of anything typed meanwhile, and goes next.
      pendingInput = rest;
      inputInFlight = true;
      void post(LOCAL_PTY_ROUTES.input, { envId: args.envId, sessionId, dataB64: chunk.toString('base64') }, AbortSignal.timeout(CONTROL_TIMEOUT_MS))
        .then((response) => {
          if (!response.ok) log('Local terminal refused input', { envId: args.envId, status: response.status });
        })
        .catch((error: unknown) => log('Local terminal input failed', { envId: args.envId, error: error instanceof Error ? error.message : String(error) }))
        .finally(() => {
          inputInFlight = false;
          flushInput();
        });
    };

    const sendResize = (cols: number, rows: number) => {
      if (sessionId === null) {
        pendingSize = { cols, rows };
        return;
      }
      void post(LOCAL_PTY_ROUTES.resize, { envId: args.envId, sessionId, cols, rows }, AbortSignal.timeout(CONTROL_TIMEOUT_MS)).catch(() => undefined);
    };

    const onEvent = (event: LocalPtyEvent) => {
      switch (event.type) {
        case 'pending':
          args.onOutput('\r\n\x1b[33mWaiting for you to approve this terminal — in PageSpace, or in the terminal running "pagespace env connect" on your computer.\x1b[0m\r\n');
          args.onApproval?.({ challengeId: event.challengeId, envId: args.envId, expiresAt: event.expiresAt });
          return;
        case 'opened':
          sessionId = event.sessionId;
          if (args.requireApproval === true && event.approved !== true) {
            // Nothing held was sent yet, and nothing will be.
            void post(LOCAL_PTY_ROUTES.kill, { envId: args.envId, sessionId, signal: 'SIGHUP' }, AbortSignal.timeout(CONTROL_TIMEOUT_MS)).catch(() => undefined);
            finish(1, 'approval_required');
            abort.abort();
            return;
          }
          args.onApproval?.(null);
          args.onOpened?.({ approved: event.approved === true });
          if (pendingSize !== null) {
            const size = pendingSize;
            pendingSize = null;
            sendResize(size.cols, size.rows);
          }
          flushInput();
          return;
        case 'data': {
          const text = decoder.write(Buffer.from(event.dataB64, 'base64'));
          if (text.length > 0) args.onOutput(text);
          return;
        }
        case 'exit':
          finish(event.code ?? 1, event.reason);
          return;
      }
    };

    const run = async () => {
      if (!deps.webUrl) {
        // The one exit that could otherwise happen before this opener returns. The caller installs the
        // session synchronously after that, and an exit inside the span would find nothing to end —
        // leaving a dead session installed under the shell's key. Every other exit follows an await.
        await Promise.resolve();
        finish(1, 'not_configured');
        return;
      }
      const response = await post(
        LOCAL_PTY_ROUTES.open,
        {
          envId: args.envId, workspaceId: args.workspaceId, shellId: args.shellId, actor: args.actor, cols: args.cols, rows: args.rows,
          ...(args.assistantConversationId && { assistantConversationId: args.assistantConversationId }),
          ...(args.command !== undefined && { command: args.command }),
          ...(args.args !== undefined && args.args.length > 0 && { args: args.args }),
        },
        abort.signal,
      );
      if (!response.ok || response.body === null) {
        const refusal = (await response.json().catch(() => null)) as { reason?: string } | null;
        log('Local terminal open refused', { envId: args.envId, status: response.status, reason: refusal?.reason });
        finish(1, refusal?.reason ?? 'error');
        return;
      }
      const reader = response.body.getReader();
      const text = new TextDecoder();
      let buffered = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffered += text.decode(value, { stream: true });
        let boundary = buffered.indexOf('\n\n');
        while (boundary !== -1) {
          const chunk = buffered.slice(0, boundary);
          buffered = buffered.slice(boundary + 2);
          boundary = buffered.indexOf('\n\n');
          if (!chunk.startsWith('data: ')) continue; // a keepalive comment
          let parsed: unknown;
          try {
            parsed = JSON.parse(chunk.slice(6));
          } catch {
            continue;
          }
          const event = localPtyEventSchema.safeParse(parsed);
          if (event.success) onEvent(event.data);
        }
      }
      // The stream ended without saying how the terminal did.
      finish(1, 'disconnected');
    };

    void run().catch((error: unknown) => {
      if (!killed) log('Local terminal stream failed', { envId: args.envId, error: error instanceof Error ? error.message : String(error) });
      finish(1, 'disconnected');
    });

    return {
      write(data) {
        if (exited) return;
        pendingInput += data;
        flushInput();
      },
      resize(cols, rows) {
        if (!exited) sendResize(cols, rows);
      },
      kill(trigger: TeardownTrigger) {
        if (killed) return;
        killed = true;
        // Hang the terminal up on the machine, then drop the stream (which the web side also treats as a hang-up).
        if (sessionId !== null && !exited) {
          void post(LOCAL_PTY_ROUTES.kill, { envId: args.envId, sessionId, signal: 'SIGHUP' }, AbortSignal.timeout(CONTROL_TIMEOUT_MS)).catch(() => undefined);
        }
        log('Local terminal killed', { envId: args.envId, trigger });
        abort.abort();
      },
      // A local machine is not paused or woken by attention: nothing to do when viewers come and go.
      setViewerAttached() {},
      isQuiesced: () => false,
    };
  };
}
