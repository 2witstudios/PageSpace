'use client';

/**
 * Settings → Local environments (GA wave 3, leaf 5). Modelled on
 * `local-mcp/`: the account-level page for the machines a person has
 * enrolled — across every drive — and what those machines will run without
 * asking. This is the user-level control [D-5] asked for, subsumed here:
 * the owner may not be looking at any drive and still needs to see every
 * machine that is theirs, what each is running right now, and revoke any
 * approval in force.
 *
 * Everything on this page is OWNER-ONLY by construction: both reads select
 * by `drive_env_local.ownerId = <caller>` on the server. Changing what a
 * machine may do (its policy, Stop, Revoke) lives on the drive settings page
 * each row links to.
 */

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, AlertTriangle, Laptop, Loader2, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useEnvApprovals, useOwnerMachines, type OwnerMachine } from '@/hooks/drive-envs/useEnvApprovals';
import { EnvActivityPanel } from '@/components/agents/EnvActivityPanel';
import { EnvApprovalsList } from '@/components/settings/EnvApprovalsList';
import { openComputerSetup } from '@/lib/open-computer-setup';
import { useDriveStore } from '@/hooks/useDrive';
import { GlobalAssistantVisibilityToggle } from '@/components/settings/GlobalAssistantVisibilityToggle';
import { AccessLevelControl, AgentExceptionsControl } from '@pagespace/lib/env-bridge/access-level-row';
import type { AccessLevel } from '@pagespace/lib/env-bridge/access-level';
import type { AgentException } from '@pagespace/lib/env-bridge/agent-exceptions';
import { patch } from '@/lib/auth/auth-fetch';
import { loadDriveAgents, reportRowMessage, statusAndLevel } from '@/components/settings/access-level-controls';

function statusOf(machine: OwnerMachine): { label: string; variant: 'default' | 'secondary' | 'outline' | 'destructive' } {
  const env = machine.env;
  if (env.substrate !== 'local') return { label: env.status, variant: 'secondary' };
  if (!env.enrolled) return { label: 'Awaiting enrollment', variant: 'outline' };
  if (env.paused) return { label: 'Stopped', variant: 'destructive' };
  if (env.status === 'connected') return { label: 'Connected', variant: 'default' };
  if (env.status === 'connecting') return { label: 'Connecting', variant: 'outline' };
  return { label: 'Not connected', variant: 'secondary' };
}

export default function LocalEnvironmentsSettingsPage() {
  const router = useRouter();
  const machines = useOwnerMachines();
  const approvals = useEnvApprovals();
  const drives = useDriveStore((state) => state.drives);
  const fetchDrives = useDriveStore((state) => state.fetchDrives);
  const canConnect = drives.some((drive) => !drive.isTrashed && (drive.isOwned || drive.role === 'ADMIN'));
  useEffect(() => { void fetchDrives(); }, [fetchDrives]);

  return (
    <div className="container mx-auto py-10 space-y-8 px-10">
      <div>
        <Button variant="ghost" size="sm" onClick={() => router.push('/settings')} className="mb-4">
          <ArrowLeft className="h-4 w-4 mr-2" />
          Back to Settings
        </Button>
        <h1 className="text-3xl font-bold mb-2">Local environments</h1>
        <p className="text-muted-foreground">Your own computers, enrolled as environments. What each is running right now, and what it will run without asking you.</p>
        {canConnect && !machines.isLoading && !machines.isError && (
          <Button className="mt-4" onClick={() => void openComputerSetup()}>Connect this computer</Button>
        )}
      </div>

      <Alert>
        <AlertTriangle className="h-4 w-4" />
        <AlertDescription>
          <strong>These run as you.</strong> A command PageSpace runs on one of these machines runs with your account&apos;s own privileges. Only you can drive a machine you enrolled; to change what it may do, stop it, or revoke it, open it in its drive&apos;s settings.
        </AlertDescription>
      </Alert>

      <section className="space-y-4" aria-labelledby="machines-heading">
        <h2 id="machines-heading" className="text-xl font-semibold">
          Your machines
        </h2>
        {machines.isLoading && machines.machines.length === 0 ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="h-8 w-8 animate-spin" />
          </div>
        ) : machines.isError ? (
          <Alert variant="destructive">
            <AlertTriangle className="h-4 w-4" />
            <AlertDescription>Failed to load your machines. Please try refreshing the page.</AlertDescription>
          </Alert>
        ) : machines.machines.length === 0 ? (
          <Card>
            <CardContent className="py-8 text-center">
              <Laptop className="h-12 w-12 text-muted-foreground mx-auto mb-4" />
              <h3 className="text-lg font-semibold mb-2">No machines enrolled</h3>
              <p className="text-muted-foreground">Connect this computer to choose a folder in PageSpace Desktop.</p>
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-3">
            {machines.machines.map((machine) => {
              const status = statusOf(machine);
              const env = machine.env;
              if (env.substrate !== 'local') return null;
              return (
                <Card key={env.id} data-testid={`machine-${env.id}`}>
                  <CardHeader className="pb-3">
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex items-center gap-3">
                        <Laptop className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                        <div>
                          <CardTitle className="text-lg">{env.label}</CardTitle>
                          <CardDescription>
                            Environment <span className="font-medium">{env.name}</span> ·{' '}
                            <Link className="underline" href={`/dashboard/${encodeURIComponent(machine.driveId)}/settings/environments?env=${encodeURIComponent(env.id)}`}>
                              open in drive settings
                            </Link>
                          </CardDescription>
                        </div>
                      </div>
                      <Badge variant={status.variant}>{status.label}</Badge>
                    </div>
                  </CardHeader>
                  <CardContent>
                    {/* The computer's status and its access level, on one line (LEN-11) — "Connected · Ask me". */}
                    <p className="mb-3 text-xs text-muted-foreground" data-testid={`machine-line-${env.id}`}>
                      {statusAndLevel(status.label, env.accessLevel, env.enrolled)}
                    </p>
                    {env.enrolled && (
                      /* Every machine here is the caller's own (the read selects by owner), so the controls are theirs. */
                      <div className="mb-3 space-y-2" data-testid={`machine-access-${env.id}`}>
                        <AccessLevelControl
                          id={`machine-${env.id}`}
                          label={env.label}
                          accessLevel={env.accessLevel}
                          effectiveAccessLevel={env.effectiveAccessLevel}
                          setLevel={(accessLevel: AccessLevel) => patch(`/api/drives/${encodeURIComponent(machine.driveId)}/envs/${encodeURIComponent(env.id)}`, { accessLevel })}
                          onChanged={() => void machines.refetch()}
                          onMessage={reportRowMessage}
                        />
                        <AgentExceptionsControl
                          id={`machine-${env.id}`}
                          agentExceptions={env.agentExceptions}
                          accessLevel={env.accessLevel}
                          loadAgents={() => loadDriveAgents(machine.driveId)}
                          setExceptions={(agentExceptions: readonly AgentException[]) => patch(`/api/drives/${encodeURIComponent(machine.driveId)}/envs/${encodeURIComponent(env.id)}`, { agentExceptions })}
                          onChanged={() => void machines.refetch()}
                          onMessage={reportRowMessage}
                        />
                      </div>
                    )}
                    {/* Every machine listed here is one the caller enrolled — the
                        read selects by owner — so the toggle is always theirs. */}
                    <div className="mb-3">
                      <GlobalAssistantVisibilityToggle
                        driveId={machine.driveId}
                        envId={env.id}
                        label={env.label}
                        visible={env.visibleToGlobalAssistant}
                        isOwner
                        onChanged={machines.refetch}
                      />
                    </div>
                    {env.enrolled && <EnvActivityPanel driveId={machine.driveId} envId={env.id} enabled tailSize={5} scope="account" />}
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </section>

      <section className="space-y-4" aria-labelledby="approvals-heading">
        <div>
          <div className="flex items-center justify-between gap-4">
            <h2 id="approvals-heading" className="text-xl font-semibold">
              Runs without asking
            </h2>
            {/* A machine reports what it holds when it connects (LEN-36): one that reconnects while this page is open is picked up here. */}
            <Button variant="outline" size="sm" onClick={approvals.refetch} disabled={approvals.isLoading}>
              <RefreshCw className="h-4 w-4" />
              Refresh
            </Button>
          </div>
          <p className="text-sm text-muted-foreground">Approvals your machines will act on without asking. Each machine reports the ones it holds when it connects, so approvals given at its own terminal prompt appear here too, marked &ldquo;Found on the computer&rdquo;. Revoking one makes the machine ask again.</p>
        </div>
        <EnvApprovalsList approvals={approvals.approvals} isLoading={approvals.isLoading} isError={approvals.isError} refetch={approvals.refetch} />
      </section>
    </div>
  );
}
