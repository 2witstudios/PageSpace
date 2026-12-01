'use client';

/**
 * Shell — the terminal pane's leaf for one PTY.
 *
 * Thin wrapper: resolves the one shared socket (`useSocket`) and hands it to
 * `XtermTerminal` keyed by `shellId` — the whole address a shell needs. Renders
 * a connecting placeholder while the socket is still being acquired (first
 * paint, or a post-auth-refresh reconnect) rather than mounting `XtermTerminal`
 * with no socket to bind to.
 *
 * the pane grid keeps shell panes mounted (hidden, not unmounted) across layout changes. No extra "fit on reveal"
 * wiring is needed here: `XtermTerminal`'s own `ResizeObserver` already fires
 * when a hidden (0×0) container regains real size, which is exactly the
 * transition a tab switch produces.
 */
import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useSocket } from '@/hooks/useSocket';
import XtermTerminal from './XtermTerminal';
import LocalTerminalApproval, { type LocalTerminalApprovalState } from './LocalTerminalApproval';

export interface ShellProps {
  /** The shell's display label, used to name the terminal region so multiple shells are distinguishable to a screen reader. */
  name?: string;
  /** The whole address — everything connect/resize/kill/editing-store needs. */
  shellId: string;
  initialInput?: string;
  onInitialInputSent?(): void;
  onReady?(): void;
  onError?(message: string): void;
}

export default function Shell({ shellId, name, initialInput, onInitialInputSent, onReady, onError }: ShellProps) {
  const socket = useSocket();
  // A terminal on the owner's own computer waiting for their approval (M2); null otherwise.
  const [approval, setApproval] = useState<LocalTerminalApprovalState | null>(null);

  if (!socket) {
    return (
      <div
        data-testid="shell-connecting"
        className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground"
      >
        <Loader2 className="size-4 animate-spin" />
        Connecting…
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Keyed by the challenge: a new question must never inherit the passkey options fetched for the last one. */}
      {approval && <LocalTerminalApproval key={`${approval.envId}:${approval.challengeId}`} approval={approval} />}
      <div className="min-h-0 flex-1">
        <XtermTerminal
          socket={socket}
          shellId={shellId}
          initialInput={initialInput}
          onInitialInputSent={onInitialInputSent}
          onReady={onReady}
          onError={onError}
          onApproval={setApproval}
          ariaLabel={name ? `Shell ${name}` : undefined}
        />
      </div>
    </div>
  );
}
