'use client';

/**
 * The per-computer setting that decides whether the owner's assistants — the
 * built-in Imago and the Classic Global Assistant — may reach this machine.
 *
 * ON FROM THE START (LEN-12): a computer created now is written visible when
 * it is created, because an assistant that cannot see the computer its owner
 * just paired helps no one. The column's own default is still `false`, and the
 * absence of a value is never a grant — rows that existed before this decision
 * keep what they were, and an owner can switch any computer off again.
 *
 * OWNER-ONLY, like every other control on a machine ([D-6]): the route decides
 * it against `drive_env_local.ownerId` and never against a drive role, so this
 * component renders read-only for anybody else rather than offering a control
 * the server will refuse.
 *
 * The copy states the guarantee and then its exact limit, in the register the
 * CLI README uses — because the limit is the part a person acts on.
 */

import { useCallback, useState } from 'react';
import { toast } from 'sonner';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { patch } from '@/lib/auth/auth-fetch';

export interface GlobalAssistantVisibilityToggleProps {
  driveId: string;
  envId: string;
  /** The machine's human label — what the confirmation names. */
  label: string;
  visible: boolean;
  /** Whether the viewer is the enrolling owner. Non-owners see the state, not a control. */
  isOwner: boolean;
  onChanged: () => void;
}

export function GlobalAssistantVisibilityToggle({ driveId, envId, label, visible, isOwner, onChanged }: GlobalAssistantVisibilityToggleProps) {
  const [saving, setSaving] = useState(false);
  const controlId = `global-assistant-visibility-${envId}`;

  const change = useCallback(
    async (next: boolean) => {
      setSaving(true);
      try {
        await patch(`/api/drives/${encodeURIComponent(driveId)}/envs/${encodeURIComponent(envId)}`, { visibleToGlobalAssistant: next });
        toast.success(
          next
            ? `Imago and the Classic Global Assistant can now see ${label} and run there when you name it`
            : `Imago and the Classic Global Assistant can no longer reach ${label}`,
        );
        onChanged();
      } catch (error) {
        toast.error('Could not change what your assistants may reach', { description: error instanceof Error ? error.message : 'Please try again.' });
      } finally {
        setSaving(false);
      }
    },
    [driveId, envId, label, onChanged],
  );

  return (
    <div className="flex items-start justify-between gap-4 rounded-md border p-3">
      <div className="space-y-1">
        <Label htmlFor={controlId} className="text-sm font-medium">
          Let your assistants use this machine
        </Label>
        <p className="text-xs text-muted-foreground">
          On from the moment this computer is paired. While it is on, Imago and the Classic Global Assistant can use this machine with your access. Turning it off also applies to existing assistant sessions bound here, and takes effect on the assistant’s next request. Commands and sensitive writes still follow the computer’s access level and its approvals.
        </p>
      </div>
      {isOwner ? (
        <Switch
          id={controlId}
          checked={visible}
          disabled={saving}
          onCheckedChange={(next) => void change(next)}
          aria-label={`Let your assistants use ${label}`}
        />
      ) : (
        <span className="shrink-0 text-xs text-muted-foreground" data-testid={`ga-visibility-readonly-${envId}`}>
          {visible ? 'On' : 'Off'}
        </span>
      )}
    </div>
  );
}
