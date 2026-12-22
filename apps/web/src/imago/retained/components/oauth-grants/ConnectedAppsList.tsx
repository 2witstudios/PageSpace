'use client';

import { useCallback, useEffect, useState } from 'react';
import { del } from '@/imago/retained/lib/auth/auth-fetch';
import { attemptStepUp, readStepUpTokenFromHash, stripStepUpTokenFromHash } from '@/imago/retained/lib/auth/step-up-ceremony';
import { useOAuthGrants, type OAuthGrant } from '@/imago/retained/hooks/useOAuthGrants';
import { Button } from '@/imago/retained/components/ui/button';
import { Skeleton } from '@/imago/retained/components/ui/skeleton';
import { Alert, AlertDescription } from '@/imago/retained/components/ui/alert';
import { AlertCircle } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/imago/retained/components/ui/alert-dialog';
import { toast } from 'sonner';

/**
 * Revoking is step-up gated (Phase 8 task cg0aqe6bu21qg2tj7lgswf38): a
 * WebAuthn tap for users with a passkey, or a single-use magic link to their
 * own inbox otherwise. A magic link redirects back to this same settings
 * page rather than the tab that requested it, so which grant to finish
 * revoking has to survive that round trip — sessionStorage carries it, the
 * URL fragment carries the resulting grant, and the mount effect below
 * reconciles the two.
 */
const PENDING_REVOKE_STORAGE_KEY = 'pagespace:pendingOAuthGrantRevokeId';

function buildRevokeActionBinding(grantId: string): Record<string, string> {
  return { op: 'revoke_oauth_grant', grantId };
}

function formatGrantDate(dateStr: string): string {
  return new Date(dateStr).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function ConnectedAppsList() {
  const { grants, isLoading, isError, refetch } = useOAuthGrants();
  const [confirmingGrant, setConfirmingGrant] = useState<OAuthGrant | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [awaitingEmailForId, setAwaitingEmailForId] = useState<string | null>(null);

  const revokeGrant = useCallback(
    async (grantId: string, stepUpToken: string) => {
      setRevokingId(grantId);
      try {
        await del(`/api/account/oauth-grants/${grantId}`, { stepUpToken });
        toast.success('Access revoked');
        refetch();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Failed to revoke access');
      } finally {
        setRevokingId(null);
        setAwaitingEmailForId(null);
        setConfirmingGrant(null);
      }
    },
    [refetch],
  );

  useEffect(() => {
    const tokenFromEmail = readStepUpTokenFromHash(window.location.hash);
    const pendingGrantId = sessionStorage.getItem(PENDING_REVOKE_STORAGE_KEY);
    if (!tokenFromEmail || !pendingGrantId) return;

    sessionStorage.removeItem(PENDING_REVOKE_STORAGE_KEY);
    const cleanedHash = stripStepUpTokenFromHash(window.location.hash);
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${cleanedHash}`);
    revokeGrant(pendingGrantId, tokenFromEmail);
  }, [revokeGrant]);

  const handleConfirmRevoke = async () => {
    if (!confirmingGrant) return;
    const grantId = confirmingGrant.id;
    setRevokingId(grantId);
    try {
      const actionBinding = buildRevokeActionBinding(grantId);
      const next = `${window.location.pathname}${window.location.search}`;
      const result = await attemptStepUp(actionBinding, next);
      if (result.status === 'awaiting_email') {
        // Only remember a pending grant once the email has actually been
        // dispatched — otherwise a failed request would leave a pending id
        // behind with no corresponding link ever on its way.
        // grantId is an opaque OAuth-grant row id, not a credential/token — CodeQL alert #250
        // flags it as clear-text sensitive-data storage purely because it's derived from
        // useOAuthGrants(); dismissed as a false positive in the Security tab.
        sessionStorage.setItem(PENDING_REVOKE_STORAGE_KEY, grantId);
        setAwaitingEmailForId(grantId);
        setConfirmingGrant(null);
        setRevokingId(null);
        return;
      }
      await revokeGrant(grantId, result.stepUpToken);
    } catch {
      // Covers both a generic WebAuthn ceremony failure and the magic-link
      // fallback request itself failing — either way, must not leave the
      // button stuck showing "Revoking…" with no way to retry.
      toast.error('Something went wrong. Please try again.');
      setRevokingId(null);
    }
  };

  if (isLoading) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }

  if (isError) {
    return (
      <Alert variant="destructive">
        <AlertCircle className="h-4 w-4" />
        <AlertDescription>Failed to load connected apps. Please try refreshing the page.</AlertDescription>
      </Alert>
    );
  }

  if (!grants || grants.length === 0) {
    return (
      <div className="py-8 text-center text-muted-foreground">
        <p>No connected apps.</p>
      </div>
    );
  }

  return (
    <>
      <div className="divide-y divide-border rounded-xl border border-border">
        {grants.map((grant) => (
          <div key={grant.id} className="flex min-h-[52px] items-center gap-3 px-3.5 py-2">
            <span
              aria-hidden="true"
              className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-fill text-[11px] font-semibold text-muted-foreground"
            >
              {grant.clientName.slice(0, 2).toUpperCase()}
            </span>
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-medium">{grant.clientName}</span>
              <span className="text-xs text-muted-foreground">
                Authorized {formatGrantDate(grant.createdAt)}
              </span>
              {grant.scopeDescriptions.length > 0 && (
                <span className="text-xs text-muted-foreground/70">{grant.scopeDescriptions.join(' · ')}</span>
              )}
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              aria-label={`Revoke ${grant.clientName}`}
              onClick={() => setConfirmingGrant(grant)}
              disabled={revokingId === grant.id}
            >
              {awaitingEmailForId === grant.id ? 'Check email…' : revokingId === grant.id ? 'Revoking…' : 'Revoke'}
            </Button>
          </div>
        ))}
      </div>

      <AlertDialog open={!!confirmingGrant} onOpenChange={(open) => !open && setConfirmingGrant(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke access for {confirmingGrant?.clientName}?</AlertDialogTitle>
            <AlertDialogDescription>
              This immediately ends its access to your account. You&apos;ll need to reconnect it if you want to
              use it again. Confirming requires a fresh passkey tap (or a confirmation email if you have no
              passkey).
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revokingId === confirmingGrant?.id}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleConfirmRevoke}
              disabled={revokingId === confirmingGrant?.id}
              className="bg-destructive hover:bg-destructive/90"
            >
              Revoke Access
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
