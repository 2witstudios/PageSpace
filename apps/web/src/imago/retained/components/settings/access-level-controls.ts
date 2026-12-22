/**
 * Classic's bindings for the shared level controls (`@pagespace/lib/env-bridge/access-level-row`):
 * how a row reports, where the drive's agent pages come from, and the one
 * line a computer's row shows — "Connected · Ask me" (LEN-11). Imago binds
 * the same controls its own way; the controls themselves are written once.
 */
import { toast } from 'sonner';
import { ACCESS_LEVEL_LABELS, type AccessLevel } from '@pagespace/lib/env-bridge/access-level';
import type { RowMessage } from '@pagespace/lib/env-bridge/access-level-row';
import { fetchWithAuth } from '@/imago/retained/lib/auth/auth-fetch';

/** A row's report from the shared controls, shown as Classic shows everything else. */
export function reportRowMessage(message: RowMessage): void {
  const options = message.detail === undefined ? undefined : { description: message.detail };
  if (message.kind === 'error') toast.error(message.text, options);
  else if (message.kind === 'warn') toast.warning(message.text, options);
  else toast.success(message.text, options);
}

/** The agent pages of a drive — what a per-assistant exception can name (LEN-13). */
export async function loadDriveAgents(driveId: string): Promise<Array<{ id: string; title: string }>> {
  const response = await fetchWithAuth(`/api/drives/${encodeURIComponent(driveId)}/agents`);
  if (!response.ok) throw new Error(`Failed to load agents (${response.status})`);
  const body = (await response.json()) as { agents?: Array<{ id: string; title: string | null }> };
  return (body.agents ?? []).map((agent) => ({ id: agent.id, title: agent.title ?? 'Untitled agent' }));
}

/** The computer's status and its access level on one line, for example "Connected · Ask me" (LEN-11). */
export function statusAndLevel(status: string, level: AccessLevel | null, enrolled: boolean): string {
  // A machine that has not enrolled yet has nothing to apply a level to.
  if (!enrolled) return status;
  return `${status} · ${level === null ? 'no access level yet' : ACCESS_LEVEL_LABELS[level]}`;
}
