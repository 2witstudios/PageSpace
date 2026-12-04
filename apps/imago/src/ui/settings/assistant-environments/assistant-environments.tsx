'use client';

import { useId, useState, type FormEvent, type ReactNode } from 'react';
import useSWR from 'swr';
import { toast } from 'sonner';
import type {
  AssistantEnvironmentSettings,
  AssistantEnvironmentSettingsRow,
  DriveEnvApprovalDTO,
  DriveEnvServerPolicyDTO,
} from '@pagespace/lib/drive-envs/env-contract';
import { ApiRequestError, del, fetchJSON, patch, post, put } from '@/retained/lib/auth/auth-fetch';
import { ConnectComputer } from './connect-computer';
import { useEditingSession } from '@/retained/stores/useEditingSession';
import { EnvActivityPanel } from '@/retained/components/agents/EnvActivityPanel';
import { Button } from '@/retained/components/ui/button';
import { Input } from '@/retained/components/ui/input';
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from '@/retained/components/ui/alert-dialog';
import { SettingsGroup, SettingsSection } from '../settings-screen/settings-screen';

const SETTINGS_URL = '/api/user/assistant-environments';
const APPROVALS_URL = '/api/env-bridge/approvals';
const OPS = {
  exec: 'Run commands',
  fs_read: 'Read files',
  fs_write: 'Write files',
  pty_open: 'Open a terminal',
} satisfies Record<DriveEnvServerPolicyDTO['ops'][number], string>;

interface Confirmation {
  title: string;
  detail: string;
  action: () => Promise<unknown>;
}

function managedStatus(status: 'none' | 'running' | 'stopped') {
  if (status === 'running') return 'Running';
  if (status === 'stopped') return 'Stopped';
  return 'Starts on first use';
}

function localStatus({ env, revoked, selectable }: AssistantEnvironmentSettingsRow) {
  if (env.substrate !== 'local') return '';
  if (revoked) return 'Revoked';
  if (!env.enrolled) return 'Awaiting enrollment';
  if (env.paused) return 'Stopped';
  if (env.status === 'connecting') return 'Connecting';
  if (env.status !== 'connected') return 'Offline';
  if (!env.visibleToGlobalAssistant) return 'Connected · assistant access off';
  if (env.serverPolicy.ops.length === 0) return 'Connected · no operations allowed';
  return selectable ? 'Connected' : 'Connected · unavailable to the assistant';
}

function EnvironmentNameForm({ label, initialName = '', busy, save }: {
  label: string;
  initialName?: string;
  busy: boolean;
  save: (name: string) => Promise<boolean>;
}) {
  const id = useId();
  const [name, setName] = useState(initialName);
  useEditingSession(`environment-name-${id}`, name !== initialName, 'form', { componentName: 'EnvironmentNameForm' });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (await save(name.trim()) && initialName === '') setName('');
  }

  return (
    <form onSubmit={submit} className="space-y-2">
      <label htmlFor={id} className="text-sm font-medium">{label}</label>
      <div className="flex flex-wrap gap-2">
        <Input id={id} className="min-w-0 flex-1" value={name} maxLength={80} required onChange={(event) => setName(event.target.value)} />
        <Button type="submit" size="sm" variant="outline" disabled={busy || !name.trim() || name === initialName}>
          {initialName ? 'Rename' : 'Create environment'}
        </Button>
      </div>
    </form>
  );
}

function LocalOperations({ env, busy, save }: {
  env: Extract<AssistantEnvironmentSettingsRow['env'], { substrate: 'local' }>;
  busy: boolean;
  save: (ops: DriveEnvServerPolicyDTO['ops']) => Promise<boolean>;
}) {
  const id = useId();
  const [ops, setOps] = useState(env.serverPolicy.ops);
  const changed = ops.length !== env.serverPolicy.ops.length || ops.some((op) => !env.serverPolicy.ops.includes(op));
  useEditingSession(`environment-ops-${id}`, changed, 'form', { componentName: 'LocalOperations' });

  return (
    <fieldset className="space-y-2" disabled={busy}>
      <legend className="text-sm font-medium">Operations PageSpace may request</legend>
      <p className="text-xs text-ink-muted">Your machine still enforces its own permissions and approvals.</p>
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {Object.entries(OPS).map(([key, label]) => {
          const op = key as DriveEnvServerPolicyDTO['ops'][number];
          return (
            <label key={op} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={ops.includes(op)}
                onChange={(event) => setOps(event.target.checked ? [...ops, op] : ops.filter((value) => value !== op))} />
              {label}
            </label>
          );
        })}
      </div>
      <Button type="button" size="sm" variant="outline" disabled={!changed} onClick={() => void save(ops)}>Save operations</Button>
    </fieldset>
  );
}

function EnvironmentRow({ row, isDefault, busy, setDefault, run, confirm, showActivity }: {
  row: AssistantEnvironmentSettingsRow;
  isDefault: boolean;
  busy: boolean;
  setDefault: (id: string) => void;
  run: (action: () => Promise<unknown>) => Promise<boolean>;
  confirm: (confirmation: Confirmation) => void;
  showActivity: boolean;
}) {
  const { env, revoked, canManageDrive, selectable } = row;
  const path = `/api/drives/${encodeURIComponent(env.driveId)}/envs/${encodeURIComponent(env.id)}`;
  const isLocal = env.substrate === 'local';
  const title = isLocal ? env.label : env.name;
  const status = isLocal ? localStatus(row)
    : selectable ? managedStatus(env.status) : 'Unavailable to the assistant';
  const canRename = canManageDrive && !revoked;
  const canManageMachine = isLocal && !revoked;

  return (
    <div className="space-y-3 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 break-words">
          <div className="text-sm font-medium text-ink">{title}</div>
          <div className="text-xs text-ink-muted">{row.driveName ?? (isLocal ? 'Local machine' : 'Managed environment')} · {status}</div>
        </div>
        {isDefault
          ? <span className="text-sm font-medium">{selectable ? 'Default' : 'Default unavailable'}</span>
          : selectable && <Button size="sm" variant="outline" disabled={busy} onClick={() => setDefault(env.id)} aria-label={`Set ${title} as default`}>Set as default</Button>}
      </div>
      {(canManageMachine || canRename) && (
        <details>
          <summary className="w-fit cursor-pointer text-sm text-ink-muted focus-visible:outline-2" aria-label={`Manage ${title}`}>Manage</summary>
          <div className="mt-3 space-y-4">
            {canRename && (
              <EnvironmentNameForm key={env.name} label="Environment name" initialName={env.name} busy={busy}
                save={(name) => run(() => patch(path, { name }))} />
            )}
            {isLocal && canManageMachine && (
              <>
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" className="mt-1" checked={env.visibleToGlobalAssistant} disabled={busy || !env.enrolled}
                    onChange={(event) => {
                      const visibleToGlobalAssistant = event.target.checked;
                      void run(() => patch(path, { visibleToGlobalAssistant }));
                    }} />
                  Allow Imago and Classic Assistant to request operations on this machine
                </label>
                <LocalOperations key={env.serverPolicy.ops.join()} env={env} busy={busy}
                  save={(ops) => run(() => patch(path, { serverPolicy: { ops, checkpoint: false } }))} />
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" disabled={busy || !env.enrolled}
                    onClick={() => void run(() => patch(path, { paused: !env.paused }))}>
                    {env.paused ? 'Resume machine' : 'Stop machine'}
                  </Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => confirm({
                    title: `Revoke ${title}?`,
                    detail: 'PageSpace will stop accepting this enrollment. Pair the computer again to use it in future sessions.',
                    action: () => del(`${SETTINGS_URL}?environmentId=${encodeURIComponent(env.id)}`),
                  })}>Revoke machine</Button>
                </div>
              </>
            )}
            {!isLocal && canManageDrive && !env.isHome && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => confirm({
                title: `Delete ${title}?`,
                detail: 'This permanently removes the environment and its files. End any active sessions first.',
                action: () => del(path),
              })}>Delete environment</Button>
            )}
          </div>
        </details>
      )}
      {showActivity && isLocal && env.enrolled && <EnvActivityPanel driveId={env.driveId} envId={env.id} enabled scope="account" tailSize={5} />}
    </div>
  );
}

function MachineApprovals({ busy, confirm }: { busy: boolean; confirm: (confirmation: Confirmation) => void }) {
  const { data, error, mutate } = useSWR(APPROVALS_URL, (url) => fetchJSON<{ approvals: DriveEnvApprovalDTO[] }>(url));
  let content: ReactNode = <p role="status" className="text-sm text-ink-muted">Loading approvals…</p>;
  if (error) content = <Button variant="outline" size="sm" onClick={() => void mutate()}>Retry loading approvals</Button>;
  else if (data?.approvals.length === 0) content = <p className="text-sm text-ink-muted">No approvals in force.</p>;
  else if (data) content = (
    <SettingsGroup>
      {data.approvals.map((approval) => (
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3" key={approval.id}>
          <div className="min-w-0 break-words text-sm">
            <p>{approval.summary}</p>
            <p className="text-xs text-ink-muted">
              {approval.envLabel ?? approval.envName}
              {approval.expiresAt ? ` · Expires ${new Date(approval.expiresAt).toLocaleDateString()}` : approval.scope === 'session' ? ' · Until machine restarts' : ' · Until revoked'}
              {approval.revokePending && ' · Revoke pending'}
            </p>
          </div>
          <Button size="sm" variant="outline" disabled={busy || approval.revokePending} onClick={() => confirm({
            title: 'Revoke approval?',
            detail: 'The machine will ask again. If it is offline, the revoke will be sent when it reconnects.',
            action: async () => {
              try {
                const result = await del<{ revoked?: boolean }>(`${APPROVALS_URL}/${encodeURIComponent(approval.id)}`);
                toast.message(result.revoked ? 'Approval revoked' : 'Revoke pending machine confirmation');
              } catch (error) {
                if (!(error instanceof ApiRequestError) || error.status !== 409 ||
                  (error.body as { reason?: unknown } | undefined)?.reason !== 'no_live_socket') throw error;
                toast.message('Revoke pending machine reconnection');
              } finally {
                await mutate();
              }
            },
          })}>Revoke approval</Button>
        </div>
      ))}
    </SettingsGroup>
  );
  return (
    <SettingsSection title="Runs without asking" description="Approvals you gave in chat for operations on your machines.">
      {content}
    </SettingsSection>
  );
}

export function AssistantEnvironments({ localOnly = false }: { localOnly?: boolean } = {}) {
  const { data, error, isLoading, mutate } = useSWR(SETTINGS_URL, (url) => fetchJSON<AssistantEnvironmentSettings>(url), {
    refreshInterval: 15_000,
  });
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      await mutate();
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not update environments.');
      return false;
    } finally {
      setBusy(false);
    }
  }

  const setDefault = (environmentId: string | null) => void run(() => put(SETTINGS_URL, { environmentId }));
  const home = data?.environments.find(({ env }) => env.isHome && env.driveId === data.homeDriveId);
  const otherEnvironments = data?.environments.filter((row) => localOnly ? row.env.substrate === 'local' : row !== home) ?? [];
  const missingDefault = !localOnly && data?.defaultEnvironmentId && !data.environments.some(({ env }) => env.id === data.defaultEnvironmentId);
  const homeIsDefault = data?.defaultEnvironmentId === null || Boolean(home && home.env.id === data?.defaultEnvironmentId);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4">
      <div className="mx-auto flex w-full max-w-settings flex-col gap-6">
        <SettingsSection title={localOnly ? 'Your machines' : 'Environments'} description={localOnly
          ? 'Manage the computers paired to your PageSpace account.'
          : 'The default applies to future Imago and Classic Assistant sessions. Existing sessions keep their assigned environment.'}>
          {isLoading && !data && <p role="status" className="text-sm text-ink-muted">Loading environments…</p>}
          {error && (
            <div className="flex flex-wrap items-center gap-2">
              <p role="alert" className="text-sm text-status-danger">{error instanceof ApiRequestError && error.status === 403 ? 'You do not have permission to manage these environments.' : 'Could not refresh environments.'}</p>
              <Button size="sm" variant="outline" onClick={() => void mutate()}>Retry</Button>
            </div>
          )}
          {data && (
            <>
              <SettingsGroup>
                {!localOnly && <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                  <div>
                    <div className="text-sm font-medium text-ink">Home</div>
                    <div className="text-xs text-ink-muted">{data.homeAvailable
                      ? `Personal managed environment · ${home?.env.substrate === 'sprite' ? managedStatus(home.env.status) : 'Starts on first use'}`
                      : 'Currently unavailable'}</div>
                  </div>
                  {homeIsDefault
                    ? <span className="text-sm font-medium">{data.homeAvailable ? 'Default' : 'Default unavailable'}</span>
                    : data.homeAvailable && <Button size="sm" variant="outline" aria-label="Set Home as default" disabled={busy} onClick={() => setDefault(null)}>Set as default</Button>}
                </div>}
                {missingDefault && <p role="status" className="px-4 py-3 text-sm text-ink-muted">Your saved default is missing or you no longer have access. Choose an available environment to change the default.</p>}
                {otherEnvironments.map((row) => (
                  <EnvironmentRow key={row.env.id} row={row} busy={busy} showActivity={localOnly} isDefault={data.defaultEnvironmentId === row.env.id}
                    run={run} setDefault={setDefault} confirm={setConfirmation} />
                ))}
              </SettingsGroup>
              {otherEnvironments.length === 0 && <p className="text-sm text-ink-muted">
                {localOnly ? 'No machines are enrolled.' : 'No other environments are available.'}
              </p>}
            </>
          )}
        </SettingsSection>
        {data && (
          <SettingsSection title="Set up an environment">
            {data.localEnabled && (
              <div className="space-y-2">
                <p className="text-sm text-ink-muted">Pair a folder on this computer with PageSpace Desktop.</p>
                <ConnectComputer homeDriveId={data.homeDriveId} />
              </div>
            )}
            {!localOnly && data.homeAvailable && (
              <EnvironmentNameForm label="New managed environment in Home" busy={busy}
                save={(name) => run(() => post(`/api/drives/${encodeURIComponent(data.homeDriveId)}/envs`, { name }))} />
            )}
          </SettingsSection>
        )}
        {data?.localEnabled && <MachineApprovals busy={busy} confirm={setConfirmation} />}
      </div>
      <AlertDialog open={confirmation !== null} onOpenChange={(open) => { if (!open && !busy) setConfirmation(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmation?.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirmation?.detail}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <Button variant="destructive" disabled={busy} onClick={async () => {
              if (confirmation && await run(confirmation.action)) setConfirmation(null);
            }}>Confirm</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
