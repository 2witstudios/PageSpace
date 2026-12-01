'use client';

/**
 * The Approve action for a terminal on the owner's own computer (M2).
 *
 * A terminal is never durably approvable, so unless the owner pre-approved
 * terminals in the machine's policy, opening one makes the MACHINE freeze the
 * request and wait. This banner is the pane's way to answer it — the same
 * owner-only route and the same passkey proof the chat's approval card uses
 * (`EnvApprovalCard`): the machine verifies the owner's authenticator signed
 * a challenge derived from the request IT froze, so this server cannot answer
 * it on its own. Always scope `once`: there is nothing to remember.
 *
 * `?envId=` lets a click that lands on another web instance be replayed to
 * the one holding the machine's socket, where the question lives.
 */
import { useEffect, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { proveOwnerClick, type WebauthnOptions } from '@/components/ai/shared/chat/env-approval/EnvApprovalCard';

export interface LocalTerminalApprovalState {
  challengeId: string;
  envId: string;
  expiresAt: number;
}

const approvalPath = (approval: LocalTerminalApprovalState) => `/api/env-bridge/approvals/${encodeURIComponent(approval.challengeId)}?envId=${encodeURIComponent(approval.envId)}`;

type Phase = { kind: 'idle' } | { kind: 'working' } | { kind: 'error'; message: string };

export default function LocalTerminalApproval({ approval }: { approval: LocalTerminalApprovalState }) {
  const [webauthn, setWebauthn] = useState<WebauthnOptions | null | undefined>(undefined);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });

  useEffect(() => {
    let cancelled = false;
    void fetchWithAuth(approvalPath(approval), { method: 'GET' })
      .then(async (response) => {
        if (cancelled) return;
        if (!response.ok) {
          setWebauthn(null);
          if (response.status === 403) setPhase({ kind: 'error', message: 'Only this computer\'s owner can approve its terminals.' });
          return;
        }
        const body = (await response.json()) as { webauthn?: WebauthnOptions };
        setWebauthn(body.webauthn ?? null);
      })
      .catch(() => {
        if (!cancelled) setWebauthn(null);
      });
    return () => {
      cancelled = true;
    };
  }, [approval]);

  const answer = async (decision: 'allow' | 'deny') => {
    setPhase({ kind: 'working' });
    try {
      let assertion: Awaited<ReturnType<typeof proveOwnerClick>> | undefined;
      if (decision === 'allow') {
        if (!webauthn || !webauthn.available) throw new Error('This computer has no passkey pinned — approve in the terminal running "pagespace env connect" instead.');
        assertion = await proveOwnerClick(webauthn, 'once');
      }
      const response = await fetchWithAuth(approvalPath(approval), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(decision === 'allow' ? { decision, scope: 'once', assertion } : { decision }),
      });
      const body = (await response.json().catch(() => ({}))) as { outcome?: string; error?: string };
      if (body.outcome !== 'allowed' && body.outcome !== 'denied') throw new Error(body.error ?? 'The approval did not go through.');
      setPhase({ kind: 'idle' });
    } catch (error) {
      setPhase({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  };

  return (
    <div data-testid="local-terminal-approval" role="alert" className="flex flex-wrap items-center gap-2 border-b bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
      <ShieldAlert className="size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">This terminal runs on your computer as you. Approve it to open it.</span>
      <Button size="sm" variant="secondary" className="h-7" disabled={phase.kind === 'working' || webauthn === undefined} onClick={() => void answer('deny')} data-testid="local-terminal-deny">
        Deny
      </Button>
      <Button size="sm" className="h-7" disabled={phase.kind === 'working' || webauthn === undefined} onClick={() => void answer('allow')} data-testid="local-terminal-approve">
        Approve
      </Button>
      {phase.kind === 'error' && <p className="basis-full text-destructive" data-testid="local-terminal-approval-error">{phase.message}</p>}
    </div>
  );
}
