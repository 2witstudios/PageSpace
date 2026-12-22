'use client';

/**
 * ONE environment's settings — the detail half of the `RolesManager` shape
 * (GA wave 3, leaf 4). For a LOCAL environment this is the place the highest-
 * consequence permission in the product — running commands on someone's
 * computer — can be seen and changed in the product:
 *
 * - **status** (connected / connecting / disconnected / stopped, enrolled or
 *   awaiting), and who owns the machine;
 * - **the ACCESS LEVEL** (LEN-7) — Files only / Ask me / Full access, the one
 *   setting for what an assistant may do on the computer without asking. It
 *   is the OWNER's alone ([D-6]): a drive admin who did not enrol the machine
 *   sees it disabled with a line naming the owner. Widening to Full access is
 *   one deliberate, confirmed step (LEN-11). The row also shows the level the
 *   machine REPORTS it applies (LEN-8), because its own policy file can lower
 *   the level and never raise it. The same control is on the list row, in
 *   Imago and in Classic;
 * - **per-assistant exceptions** (LEN-13) — No access, or Ask me on a Full
 *   access computer, for the owner's assistant or one agent page. Read on
 *   every request, so removing one takes effect at once;
 * - **effective capability**, rendered by `intersectCapabilities` over what
 *   the machine ADVERTISED and the access level, with the machine's own policy
 *   file unknown here and SAID so rather than pretended;
 * - **activity** — the live panel, owner only;
 * - **Stop / Resume** (owner only) and **Revoke** (owner OR drive admin —
 *   a reduction is not driving).
 *
 * Registered with `useEditingStore` while mounted: a change in flight must
 * not be torn down by a background revalidation or an auth refresh.
 */

import { useCallback, useMemo, useState } from 'react';
import useSWR from 'swr';
import { ChevronLeft, Laptop, Loader2, Pause, Play, ShieldOff } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/imago/retained/components/ui/button';
import { Badge } from '@/imago/retained/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/imago/retained/components/ui/card';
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
import { del, fetchWithAuth, patch } from '@/imago/retained/lib/auth/auth-fetch';
import { useEditingSession } from '@/imago/retained/stores/useEditingSession';
import { EnvActivityPanel } from '@/imago/retained/components/agents/EnvActivityPanel';
import { intersectCapabilities } from '@pagespace/lib/env-bridge/intersect-capabilities';
import { DESKTOP_PERMISSION_GUIDANCE } from '@pagespace/lib/env-bridge/desktop-pairing';
import { GRANT_OPS, type GrantOp } from '@pagespace/lib/env-bridge/grant';
import type { AccessLevel } from '@pagespace/lib/env-bridge/access-level';
import type { AgentException } from '@pagespace/lib/env-bridge/agent-exceptions';
import { AccessLevelControl, AgentExceptionsControl } from '@pagespace/lib/env-bridge/access-level-row';
import type { DriveEnvDTO } from '@pagespace/lib/drive-envs/env-contract';
import { loadDriveAgents, reportRowMessage } from './access-level-controls';

const OP_LABEL: Record<GrantOp, string> = { exec: 'Run commands', fs_read: 'Read files', fs_write: 'Write files', pty_open: 'Terminal' };

type LocalEnv = Extract<DriveEnvDTO, { substrate: 'local' }>;

interface MemberLike {
  userId: string;
  user?: { name?: string | null; email?: string | null } | null;
  name?: string | null;
  email?: string | null;
}

async function membersFetcher(url: string): Promise<{ members: MemberLike[] }> {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw new Error(`Failed to load members (${response.status})`);
  return response.json();
}

/** A name for the owner when the drive's member list has one; the id otherwise (never nothing). */
export function ownerDisplayName(ownerId: string | null, members: MemberLike[] | undefined): string {
  if (ownerId === null) return 'an erased account';
  const member = members?.find((m) => m.userId === ownerId);
  return member?.user?.name ?? member?.name ?? member?.user?.email ?? member?.email ?? ownerId;
}

export interface EnvironmentEditorProps {
  driveId: string;
  env: LocalEnv;
  /** The signed-in user's id — compared to `env.ownerId`, never to a drive role. */
  viewerId: string | null;
  /** Drive owner or admin: may Revoke (delete), never drive. */
  canAdminister: boolean;
  onChanged: () => void;
  onBack: () => void;
  onRevoked: () => void;
}

function statusOf(env: LocalEnv): { label: string; variant: 'default' | 'secondary' | 'outline' | 'destructive' } {
  if (!env.enrolled) return { label: 'Awaiting enrollment', variant: 'outline' };
  if (env.paused) return { label: 'Stopped', variant: 'destructive' };
  if (env.status === 'connected') return { label: 'Connected', variant: 'default' };
  if (env.status === 'connecting') return { label: 'Connecting', variant: 'outline' };
  return { label: 'Not connected', variant: 'secondary' };
}

export function EnvironmentEditor({ driveId, env, viewerId, canAdminister, onChanged, onBack, onRevoked }: EnvironmentEditorProps) {
  const isOwner = viewerId !== null && env.ownerId === viewerId;
  const [saving, setSaving] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const { data: membersData } = useSWR(`/api/drives/${encodeURIComponent(driveId)}/members`, membersFetcher, { revalidateOnFocus: false });
  const ownerName = ownerDisplayName(env.ownerId, membersData?.members);
  const envPath = `/api/drives/${encodeURIComponent(driveId)}/envs/${encodeURIComponent(env.id)}`;

  useEditingSession(`drive-env-editor-${env.id}`, true, 'form', { componentName: 'EnvironmentEditor' });

  const effective = useMemo(
    () =>
      intersectCapabilities(
        // Before the first hello the machine has advertised nothing: every op reads as not yet possible.
        env.capabilities ?? { shell: false, pty: false, fs: false, checkpoint: false },
        { ops: env.serverPolicy.ops, checkpoint: env.serverPolicy.checkpoint },
        // The machine's own policy file is not known to the server; it can only narrow. Taken as open here and SAID so below.
        { ops: [...GRANT_OPS], checkpoint: false },
      ),
    [env.capabilities, env.serverPolicy],
  );

  const setPaused = useCallback(
    async (paused: boolean) => {
      setSaving('paused');
      try {
        await patch(envPath, { paused });
        toast.success(paused ? `Stopped ${env.label}: PageSpace will sign nothing for it until you resume` : `Resumed ${env.label}`);
        onChanged();
      } catch (error) {
        toast.error(paused ? 'Could not stop the environment' : 'Could not resume the environment', { description: error instanceof Error ? error.message : 'Please try again.' });
      } finally {
        setSaving(null);
      }
    },
    [env.label, envPath, onChanged],
  );

  const revoke = useCallback(async () => {
    setSaving('revoke');
    try {
      await del(`${envPath}?force=true`);
      toast.success(`Revoked ${env.label}: the machine's key is deleted and the environment is gone`);
      onRevoked();
    } catch (error) {
      toast.error('Could not revoke the environment', { description: error instanceof Error ? error.message : 'Please try again.' });
    } finally {
      setSaving(null);
      setConfirmRevoke(false);
    }
  }, [env.label, envPath, onRevoked]);

  const status = statusOf(env);

  return (
    <div className="space-y-6" data-testid={`env-editor-${env.id}`}>
      <Button variant="ghost" size="sm" onClick={onBack}>
        <ChevronLeft className="h-4 w-4 mr-1" />
        Back to environments
      </Button>

      <Card>
        <CardHeader>
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-center gap-3">
              <Laptop className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
              <div>
                <CardTitle className="text-lg">{env.name}</CardTitle>
                <CardDescription>
                  On {env.label} · owned by <span data-testid="env-owner-name">{ownerName}</span>
                </CardDescription>
              </div>
            </div>
            <Badge variant={status.variant} data-testid="env-status">
              {status.label}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-6">
          {!isOwner && (
            <p className="rounded-md border border-border bg-muted/30 p-3 text-sm text-muted-foreground" data-testid="env-read-only-notice">
              Only this machine&apos;s owner, {ownerName}, can change what it may run or stop it. Drive admins can delete or revoke it, but not drive it.
            </p>
          )}

          <section aria-labelledby={`access-${env.id}`} className="space-y-3" data-testid="env-access-level">
            <div>
              <h3 id={`access-${env.id}`} className="text-sm font-semibold">
                Access level
              </h3>
              <p className="text-xs text-muted-foreground">
                One setting for what an assistant can do on {env.label} without asking you. It reaches the computer the next time it connects — at once if it is connected now.
              </p>
            </div>
            {env.accessLevel === null && (
              <p className="rounded-md border border-border bg-muted/30 p-3 text-sm" data-testid="env-access-level-unset">
                This computer was paired before access levels existed and has none yet. Choose one here; until then it keeps the permissions it had.
              </p>
            )}
            {/* The same control the list row, Imago and the Desktop dialog offer — written once, in the shared library. */}
            <AccessLevelControl
              id={`env-editor-${env.id}`}
              label={env.label}
              accessLevel={env.accessLevel}
              effectiveAccessLevel={env.effectiveAccessLevel}
              disabled={!isOwner}
              setLevel={(accessLevel: AccessLevel) => patch(envPath, { accessLevel })}
              onChanged={onChanged}
              onMessage={reportRowMessage}
            />
            {env.accessLevel !== null && env.effectiveAccessLevel === null && env.status === 'connected' && (
              <p className="text-xs text-muted-foreground" data-testid="env-effective-level-pending">This computer has not confirmed the level yet.</p>
            )}
            <h3 className="pt-2 text-sm font-semibold">Exceptions for specific assistants</h3>
            <p className="text-xs text-muted-foreground">
              Every assistant gets the access level above unless you say otherwise here. <strong>No access</strong> means it cannot use this computer at all.
              {env.accessLevel === 'full_access' ? ' On this Full access computer you can also choose' : ' Ask me is an option only on a Full access computer, where it means'} <strong>Ask me</strong> for one assistant.
            </p>
            <AgentExceptionsControl
              id={`env-editor-${env.id}`}
              agentExceptions={env.agentExceptions}
              accessLevel={env.accessLevel}
              disabled={!isOwner}
              loadAgents={() => loadDriveAgents(driveId)}
              setExceptions={(agentExceptions: readonly AgentException[]) => patch(envPath, { agentExceptions })}
              onChanged={onChanged}
              onMessage={reportRowMessage}
            />
          </section>

          <section aria-labelledby={`effective-${env.id}`} className="space-y-2">
            <h3 id={`effective-${env.id}`} className="text-sm font-semibold">
              What can actually run
            </h3>
            <ul className="space-y-1 text-sm" data-testid="env-effective">
              {(['fs_read', 'fs_write', 'exec', 'pty_open'] as const).map((op) => (
                <li key={op} className="flex items-center justify-between" data-op={op} data-allowed={effective[op] ? 'true' : 'false'}>
                  <span>{OP_LABEL[op]}</span>
                  <span className={effective[op] ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground'}>{effective[op] ? 'Possible' : 'Not possible'}</span>
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">
              {env.capabilities === null
                ? 'The machine has not connected yet, so nothing can run until it does.'
                : 'This combines the computer’s advertised capabilities with the access level above. The computer’s local policy file can only lower the level, and its approvals can further restrict individual requests.'}
            </p>
            {isOwner && env.accessLevel === null && (
              <p className="text-xs text-muted-foreground">
                Paired with PageSpace Desktop? {DESKTOP_PERMISSION_GUIDANCE}
                {' '}For a CLI pairing, run <code>pagespace env policy</code> on the paired computer.
              </p>
            )}
          </section>

          <section className="flex flex-wrap gap-2" aria-label="Environment actions">
            {isOwner && env.enrolled && (
              <Button variant={env.paused ? 'default' : 'outline'} size="sm" disabled={saving !== null} onClick={() => void setPaused(!env.paused)} data-testid="env-stop-resume">
                {saving === 'paused' ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : env.paused ? <Play className="h-4 w-4 mr-1" /> : <Pause className="h-4 w-4 mr-1" />}
                {env.paused ? 'Resume' : 'Stop'}
              </Button>
            )}
            {(isOwner || canAdminister) && (
              <Button variant="destructive" size="sm" disabled={saving !== null} onClick={() => setConfirmRevoke(true)} data-testid="env-revoke">
                <ShieldOff className="h-4 w-4 mr-1" />
                Revoke
              </Button>
            )}
          </section>
        </CardContent>
      </Card>

      {isOwner && env.enrolled && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Activity</CardTitle>
            <CardDescription>What is running on {env.label} right now, and what ran. Only you can see this.</CardDescription>
          </CardHeader>
          <CardContent>
            <EnvActivityPanel driveId={driveId} envId={env.id} enabled tailSize={20} />
          </CardContent>
        </Card>
      )}

      <AlertDialog open={confirmRevoke} onOpenChange={setConfirmRevoke}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke {env.label}?</AlertDialogTitle>
            <AlertDialogDescription>
              The machine&apos;s key is deleted, its connection is closed, every session inside this environment ends, and the environment is removed from this drive. To use the machine again it must be enrolled from scratch. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={saving === 'revoke'}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void revoke()} disabled={saving === 'revoke'} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
              Revoke
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
