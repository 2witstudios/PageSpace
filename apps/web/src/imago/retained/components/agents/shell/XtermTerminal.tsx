"use client";

/**
 * XtermTerminal — the xterm wrapper for a shell PTY (name kept: it wraps
 * xterm, "terminal" survives nowhere else in this surface's naming).
 *
 * Ported from `page-views/machine/XtermTerminal.tsx` for the agent-sessions
 * rebuild. The only address a shell needs is `{shellId}` — no scope tuple
 * (`machineId`/`projectName`/`branchName`), since the SESSION owns the
 * sandbox and a shell is just a named PTY inside it (see the agent-sessions
 * contract). `shellId` therefore serves both roles the old `sessionId` prop
 * served: the connect effect's re-mount key AND the editing-store session id
 * — one id, not two.
 *
 * Wire events are the re-keyed `shell:*` family (`shell:connect`/`shell:input`/
 * `shell:resize`/`shell:disconnect` outbound; `shell:output`/`shell:ready`/
 * `shell:closed`/`shell:error` inbound) — everything else (connectionId-per-mount
 * multiplexing over one shared socket, the starting-prompt delivery gate,
 * reconnect repaint, resize-on-reveal) is unchanged from the machine pane's
 * terminal.
 */
import { useEffect, useRef } from 'react';
import type { Socket } from 'socket.io-client';
import type { Terminal as XtermTerminalInstance } from '@xterm/xterm';
// Not cosmetic: xterm's overlay layers (selection, viewport, helper textarea,
// char-measure) are positioned absolute and rely on this sheet making
// `.xterm`/`.xterm-screen` their containing block. Without it the selection
// highlight paints relative to the nearest positioned ANCESTOR — i.e. into a
// different pane — and cell measurement/scrolling break. This import was lost
// once already when its previous host (`MachineView`) was deleted; it lives
// here now, beside the only `Terminal` construction site (a `position:
// relative` backstop also exists in `globals.css`).
import '@xterm/xterm/css/xterm.css';
import { useEditingStore } from '@/imago/retained/stores/useEditingStore';
import { useXtermTheme } from '@/imago/retained/hooks/useXtermTheme';
import { getCssVar } from '@/imago/retained/lib/theme/css-color-resolution';
import { toPtyInput } from './pty-input';

const FALLBACK_FONT_FAMILY = "ui-monospace, SFMono-Regular, Menlo, Monaco, 'Courier New', monospace";

/** Printed into a bound shell when its socket's transport drops — cleared by the
 * repaint when the re-bind's `ready` replays the session's scrollback. */
export const RECONNECTING_NOTICE = '\r\n\x1b[90mConnection lost — reconnecting…\x1b[0m';

/** How long to wait for a cold agent to print something before writing the
 * starting prompt anyway. Some agents boot silently; the prompt still has to
 * go in, and a wait this short is invisible next to a Sprite cold boot. */
const PROMPT_BACKSTOP_MS = 3000;

interface XtermTerminalProps {
  /** Accessible name for the terminal region — the pane's own label (e.g. "shell-1"), so multiple shells are distinguishable. */
  ariaLabel?: string;
  socket: Socket;
  /** The whole address — everything connect/resize/kill/editing-store needs. Callers
   *  should key their component with this same value so switching shells re-mounts
   *  instead of reusing stale listeners. */
  shellId: string;
  /** Typed into the PTY (with a trailing newline) once it's ready — the optional starting prompt from the shell's picker. Sent AT MOST ONCE per mount; the caller must drop it (see `onInitialInputSent`) so a later re-mount doesn't retype it at a running agent. */
  initialInput?: string;
  onInitialInputSent?(): void;
  onReady?(): void;
  onError?(message: string): void;
  /** A terminal on the owner's own computer is waiting for their approval (M2); `null` once answered. */
  onApproval?(approval: { challengeId: string; envId: string; expiresAt: number } | null): void;
}

export default function XtermTerminal({ socket, shellId, initialInput, onInitialInputSent, onReady, onError, onApproval, ariaLabel }: XtermTerminalProps) {
  // Read at event time (like onReady/onError) so a new closure never re-mounts the PTY.
  const onApprovalRef = useRef(onApproval);
  onApprovalRef.current = onApproval;
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<XtermTerminalInstance | null>(null);
  // Read at ready-time, not captured in the connect effect's deps — same reason
  // as onReady/onError below: this component must not re-mount (and re-attach
  // its PTY) just because the parent re-rendered with a new closure.
  const initialInputRef = useRef({ input: initialInput, onSent: onInitialInputSent });
  initialInputRef.current = { input: initialInput, onSent: onInitialInputSent };
  const theme = useXtermTheme();
  // Read at creation time only — the connect effect below is intentionally
  // NOT keyed on `theme` (see its own comment), so later theme changes are
  // pushed live via the effect further down instead of through this ref.
  const themeRef = useRef(theme);
  themeRef.current = theme;

  // Live theme updates without tearing down the [socket, shellId]-keyed
  // connection effect — xterm supports assigning `options.theme` directly.
  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.options.theme = theme;
    }
  }, [theme]);

  useEffect(() => {
    if (!containerRef.current) return;

    let cancelled = false;
    let teardown: (() => void) | undefined;

    // Several shells can share ONE socket (one connection per browser tab, not
    // per shell) — this id is how the realtime bridge (and this listener) tells
    // this shell's PTY stream apart from a sibling shell's on the exact same
    // socket. Fresh per mount; switching shells re-mounts (keyed by shellId at
    // the call site) and gets a new one.
    const connectionId = crypto.randomUUID();

    void (async () => {
      try {
        const [{ Terminal }, { FitAddon }] = await Promise.all([
          import('@xterm/xterm'),
          import('@xterm/addon-fit'),
        ]);

        if (cancelled || !containerRef.current) return;

        const fontFamily = getCssVar('--font-mono') || FALLBACK_FONT_FAMILY;
        const terminal = new Terminal({
          cursorBlink: true,
          theme: themeRef.current,
          fontFamily,
          fontSize: 13,
          cursorStyle: 'bar',
          letterSpacing: 0,
          lineHeight: 1.35,
        });
        terminalRef.current = terminal;
        const fitAddon = new FitAddon();
        terminal.loadAddon(fitAddon);
        terminal.open(containerRef.current);
        fitAddon.fit();

        const onData = terminal.onData((data) => {
          // Disconnected: this would only sit in socket.io's send buffer and
          // flush on the NEW server socket ahead of our re-bind (a client's
          // 'connect' event fires only after its buffered emits are flushed),
          // where the server drops it — its connectionId isn't active there
          // yet (see `onInput`'s `activeConnectionIds.has` guard). It is lost
          // either way; not emitting it avoids pinning it in that buffer.
          if (!socket.connected) return;
          socket.emit('shell:input', { data, connectionId });
        });

        // Every mounted XtermTerminal shares this one socket, so every one of
        // its listeners sees every shell's events — drop anything tagged with
        // a DIFFERENT connectionId rather than rendering it into this shell.
        const isMine = (payload: { connectionId?: string } | undefined) =>
          payload?.connectionId === undefined || payload.connectionId === connectionId;

        /**
         * The starting prompt goes in as INPUT, exactly as if the user had typed
         * it — the agent CLI is the PTY's foreground process, so it reads the
         * line off its own stdin.
         *
         * WHEN it goes in matters. On a cold start the bridge emits `ready` the
         * moment the binary is exec'd, which is not the moment an interactive
         * agent (a raw-mode TUI) starts reading stdin — writing into that window
         * risks the prompt being discarded as the app takes over the tty. So the
         * write waits for the agent's FIRST OUTPUT (it is up and drawing), with a
         * timer as the backstop for an agent that prints nothing on boot.
         *
         * IT ONLY EVER LANDS IN A FRESH BOOT. An agent that is already running has
         * reached some state of its own — a half-typed answer, a `y/n`
         * confirmation — and a line plus a carriage return arriving there is
         * destructive. Two signals say the PTY was already alive, and the prompt
         * is DISCARDED (spent, not written) on either:
         *
         *   - `resumed`, from the bridge: it picked up a Sprite exec session that
         *     was still running. This is the one the client cannot infer — after a
         *     realtime restart, a connect to an agent running for hours takes the
         *     bridge's CREATE path and would otherwise look exactly like a cold
         *     boot.
         *   - a NON-EMPTY `scrollback`: a reattach to a PTY that has already
         *     printed. (An empty scrollback is a reattach to a PTY that has
         *     emitted nothing — the boot this shell is waiting for, reached through
         *     a re-mount. React's StrictMode does exactly that in development, so
         *     treating every reattach as unsafe would mean the prompt never worked
         *     while developing this feature.)
         *
         * Latched, because `ready` can fire more than once for one shell and
         * output certainly can.
         */
        let initialInputSent = false;
        let promptTimer: ReturnType<typeof setTimeout> | undefined;
        // Nothing may be typed before `ready` has been SEEN, because `ready` is
        // what carries `resumed` — the answer to "is this agent already running".
        // Output can beat it here (it is the server's ordering, not ours, and the
        // server does work between opening the shell and announcing it), and
        // typing on first output alone would type into an agent whose state we had
        // not yet been told.
        let readySeen = false;
        /** Has the agent drawn anything? Proof it is up and reading its stdin. */
        let outputSeen = false;
        /** A re-bind's `ready` (see `handleSocketConnect` below) replays the
         * session's scrollback, and this terminal already displays everything
         * from before the drop — writing the replay on top would duplicate it.
         * Repaint instead: reset the buffer (the Terminal instance and its DOM
         * stay) and let the replay redraw, which also delivers output produced
         * while the socket was down. Consumed by the first `ready` after a
         * re-bind, so a later duplicate `ready` cannot wipe live output. */
        let repaintOnReady = false;

        /** Spends the prompt without writing it — for a session that is past
         * taking one. The caller drops it either way, so it can never come back. */
        const discardInitialInput = () => {
          if (initialInputSent) return;
          initialInputSent = true;
          clearTimeout(promptTimer);
          initialInputRef.current.onSent?.();
        };

        const sendInitialInput = () => {
          const { input, onSent } = initialInputRef.current;
          if (!input || initialInputSent || !readySeen) return;
          // Either branch below settles the pending backstop, so disarm it here —
          // leaving it merely "fired" would make handleReady's
          // `promptTimer === undefined` re-arm check refuse a re-bind's fresh arm.
          clearTimeout(promptTimer);
          promptTimer = undefined;
          // A disconnected socket BUFFERS this emit and flushes it on reconnect,
          // carrying a connectionId the server no longer knows — so it is dropped
          // there, while `onSent` here would already have spent the prompt. Keep it
          // unspent instead: whether a later connect may deliver it is decided by
          // that connect's own `resumed`, which is the only safe judge.
          if (socket.connected === false) return;
          initialInputSent = true;
          for (const chunk of toPtyInput(input)) {
            socket.emit('shell:input', { data: chunk, connectionId });
          }
          // Only now is the prompt spent — the caller drops it, so a later
          // re-mount reattaches instead of typing it at a running agent again.
          onSent?.();
        };

        const handleOutput = (payload: { data: string; connectionId?: string }) => {
          if (!isMine(payload)) return;
          terminal.write(payload.data);
          outputSeen = true;
          // The agent is alive and drawing; it can take its prompt — but only once
          // `ready` has told us WHICH agent this is (see `readySeen`).
          sendInitialInput();
        };
        const handleReady = (payload: { scrollback?: string; resumed?: boolean; connectionId?: string } = {}) => {
          if (!isMine(payload)) return;
          readySeen = true;
          if (repaintOnReady) {
            repaintOnReady = false;
            // Only a ready that CARRIES a replay repaints. One without (the
            // session died while disconnected and the server cold-created a
            // fresh PTY, or a resumed session whose over-cap ring trimmed to
            // empty) has nothing to redraw from — resetting would blank a shell
            // full of history; keeping the buffer and letting new output append
            // under the reconnect notice preserves it.
            if (payload.scrollback) terminal.reset();
          }
          if (payload.scrollback) terminal.write(payload.scrollback);
          useEditingStore.getState().startEditing(shellId, 'shell', { componentName: 'shell' });

          // Already running (see above): the prompt is spent, never written.
          const alreadyRunning = payload.resumed === true || Boolean(payload.scrollback);
          if (alreadyRunning) {
            discardInitialInput();
          } else if (outputSeen) {
            // It was already drawing before this arrived: it is up, and now we know
            // it is a fresh boot. No reason to make the user wait out the backstop.
            sendInitialInput();
          } else if (initialInputRef.current.input && !initialInputSent && promptTimer === undefined) {
            promptTimer = setTimeout(sendInitialInput, PROMPT_BACKSTOP_MS);
          }
          onReady?.();
        };
        const handleClosed = (payload: { exitCode: number; connectionId?: string }) => {
          if (!isMine(payload)) return;
          dead = true;
          // Nothing left to edit: a dead shell must not go on blocking auth
          // refresh / SWR updates for this shellId until whenever it happens
          // to unmount (teardown's own endEditing is now redundant, and stays
          // as a no-op safety net — the store deletes-if-present).
          useEditingStore.getState().endEditing(shellId);
          onApprovalRef.current?.(null);
          terminal.writeln(`\r\n\x1b[90mProcess exited with code ${payload.exitCode}\x1b[0m`);
        };
        const handleApproval = (payload: { approval: { challengeId: string; envId: string; expiresAt: number } | null; connectionId?: string }) => {
          if (!isMine(payload)) return;
          onApprovalRef.current?.(payload.approval);
        };
        const handleError = (payload: { message: string; connectionId?: string; recoverable?: boolean }) => {
          if (!isMine(payload)) return;
          // ADVISORY vs FATAL. `shell:error` is otherwise the server saying "this
          // binding is finished", so marking the pane dead is right — it stops a
          // doomed reconnect loop. But some refusals leave the shell perfectly
          // alive (an over-cap paste is rejected; the PTY never saw it), and
          // killing the pane for one of those loses the user's live session over
          // a recoverable mistake. Those arrive flagged, and only get printed.
          if (payload.recoverable) {
            terminal.writeln(`\r\n\x1b[33m${payload.message}\x1b[0m`);
            return;
          }
          dead = true;
          useEditingStore.getState().endEditing(shellId);
          onApprovalRef.current?.(null);
          terminal.writeln(`\r\n\x1b[31mError: ${payload.message}\x1b[0m`);
          onError?.(payload.message);
        };

        /**
         * The PTY binding is per TRANSPORT CONNECTION, not per socket object:
         * socket.io reuses this same Socket across a transport reconnect, so this
         * effect (keyed [socket, shellId]) never re-runs for one — but the
         * server side of the binding died with the transport (each server socket
         * holds its own connection registry and tears every shell down on
         * disconnect), leaving a shell that looks alive while its PTY drifts
         * toward the server's detached-idle reap. So the bind is re-emitted on
         * every `connect`. The server treats a connect for a shell whose session
         * is still live as a reattach, so re-binding is idempotent: same
         * connectionId (the new server socket has a fresh registry, so it cannot
         * collide), same client listeners, no new PTY.
         */
        let bound = false;
        /** The PTY this shell was showing is finished — the process exited
         * (`closed`) or the binding was refused (`error`). A re-bind after that
         * would not reattach anything: the server has no session under the key
         * anymore, so the connect would take its cold CREATE path and silently
         * launch (and bill) a brand-new agent nobody asked for, in a shell whose
         * screen says the old one ended. Dead shells stay dead; only an explicit
         * user action (re-opening the shell) may connect again, via a fresh
         * mount. */
        let dead = false;
        const handleSocketConnect = () => {
          if (dead) return;
          if (bound) {
            // A re-bind targets a NEW server-side binding. What the old one told
            // us no longer holds: its `ready` must repaint (the reattach replays
            // the scrollback), and the prompt gates must be re-proven — the new
            // binding's own `ready` carries the only trustworthy `resumed`, and
            // only ITS output shows the agent is up. Stale latches here would
            // type the starting prompt on the old binding's evidence, and the
            // old binding's armed backstop would fire against the new one — the
            // new `ready` arms its own if the prompt is still deliverable.
            repaintOnReady = true;
            readySeen = false;
            outputSeen = false;
            clearTimeout(promptTimer);
            promptTimer = undefined;
            // Its approval question may have been answered meanwhile, and a reattach only
            // speaks of one that is still open: drop it, and let the server ask again.
            onApprovalRef.current?.(null);
          }
          // `connect` also fires for the INITIAL connection when this shell
          // mounted while the socket was still down — that first bind is not a
          // re-bind, so none of the above applies to it.
          bound = true;
          socket.emit('shell:connect', { shellId, connectionId, cols: terminal.cols, rows: terminal.rows });
        };
        const handleSocketDisconnect = () => {
          // Nothing is torn down here — the terminal, its buffer and every
          // listener stay, waiting for the re-bind. Just tell the user their
          // shell went quiet for a reason. A dead shell stays quiet: it will not
          // re-bind, so promising "reconnecting" would be a lie.
          if (!bound || dead) return;
          terminal.writeln(RECONNECTING_NOTICE);
        };

        // Register listeners BEFORE emitting shell:connect so we don't
        // miss early shell:ready / shell:output events.
        socket.on('shell:output', handleOutput);
        socket.on('shell:ready', handleReady);
        socket.on('shell:closed', handleClosed);
        socket.on('shell:error', handleError);
        socket.on('shell:approval', handleApproval);
        socket.on('connect', handleSocketConnect);
        socket.on('disconnect', handleSocketDisconnect);

        // A kept-alive shell is CSS-hidden (display:none) when its tab is not
        // the active one. While hidden the container has zero size, so any
        // fit() would compute garbage cols/rows and emit a bogus 0-wide resize
        // to the PTY. Gate on real visibility: the ResizeObserver still fires
        // when the container goes from display:none back to a real size, so
        // re-showing a hidden shell triggers exactly one correct refit.
        const isVisible = () => {
          const el = containerRef.current;
          return !!el && el.offsetParent !== null && el.clientWidth > 0 && el.clientHeight > 0;
        };

        const resize: { observer?: ResizeObserver; raf?: number } = {};
        teardown = () => {
          resize.observer?.disconnect();
          if (resize.raf !== undefined) cancelAnimationFrame(resize.raf);
          // The pending write is cancelled, but the prompt is NOT spent: this shell
          // may be going away only for a moment (StrictMode remounts it in
          // development; a tab switch remounts it later), and the agent it
          // was meant for may still be booting. Whether the next connect may
          // deliver it is decided there, from `resumed`/`scrollback` — not guessed
          // here.
          clearTimeout(promptTimer);
          onData.dispose();
          socket.off('shell:output', handleOutput);
          socket.off('shell:ready', handleReady);
          socket.off('shell:closed', handleClosed);
          socket.off('shell:error', handleError);
          socket.off('shell:approval', handleApproval);
          onApprovalRef.current?.(null);
          socket.off('connect', handleSocketConnect);
          socket.off('disconnect', handleSocketDisconnect);
          // Tell the server THIS shell is gone (not the whole socket) — with
          // several shells multiplexed over one socket, only an explicit
          // per-connection signal (not the socket's own disconnect/idle
          // timeout) correctly reflects "this one shell closed".
          socket.emit('shell:disconnect', { connectionId });
          terminal.dispose();
          if (terminalRef.current === terminal) {
            terminalRef.current = null;
          }
          useEditingStore.getState().endEditing(shellId);
        };

        // The tracking row for this shell must already exist — the pane picker's
        // `POST /api/agent-workspaces/{sessionId}/shells` (`AgentPanes.tsx`'s
        // `handlePickShell`) reserves it before this component is ever bound to
        // it, so connecting here only ever attaches to (or resumes) an
        // already-known session.
        //
        // Bind now if the socket is up; otherwise the `connect` handler does the
        // first bind when it comes up. (Emitting while down would only sit in
        // socket.io's send buffer and flush as a DUPLICATE of that bind.)
        if (socket.connected) handleSocketConnect();

        resize.observer = new ResizeObserver(() => {
          // Coalesce to one fit per frame: dragging a pane's ResizableHandle
          // streams observations, and each fit() + shell:resize is real work
          // for the renderer AND a PTY round-trip. The trailing frame always
          // runs, so the final geometry is never skipped.
          if (resize.raf !== undefined) return;
          resize.raf = requestAnimationFrame(() => {
            resize.raf = undefined;
            // Skip while hidden (0×0) — avoids garbage fits and 0-wide
            // resizes. Fires again with correct dims when the shell is
            // re-shown.
            if (!isVisible()) return;
            fitAddon.fit();
            socket.emit('shell:resize', { cols: terminal.cols, rows: terminal.rows, connectionId });
          });
        });
        resize.observer.observe(containerRef.current!);

        if (cancelled) teardown();
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to initialize terminal';
        onError?.(message);
        teardown?.();
      }
    })();

    return () => {
      cancelled = true;
      teardown?.();
    };
  // onReady/onError are intentionally omitted — callers must stabilise them
  // with useCallback. Including them would re-mount the terminal on every
  // parent render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [socket, shellId]);

  // NAMED, not announced. xterm renders into a bare div, so without a role and
  // label a screen reader cannot say what this region is or let the user jump to
  // it — that part this fixes, and it is why each pane carries its own label.
  //
  // Deliberately NO `aria-live`: xterm marks its own row container
  // `aria-hidden`, so a live region here would have nothing announceable inside
  // it — the attribute would read as an accessibility guarantee we do not
  // actually provide. Announcing output is xterm's `screenReaderMode` option,
  // which builds its own live region and carries a real rendering cost; turning
  // it on belongs with a user-facing preference, not on by default for everyone.
  return (
    <div
      ref={containerRef}
      className="w-full h-full"
      role="log"
      aria-label={ariaLabel ?? 'Shell output'}
    />
  );
}
