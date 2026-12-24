'use client';

import { useEffect, useRef } from 'react';
import useSWR from 'swr';
import { useDriveStore } from '@/hooks/useDrive';
import { fetchJSON } from '@/lib/auth/auth-fetch';
import { useOrgReauthStore } from '@/stores/useOrgReauthStore';
import type { LockedDrive } from '@/imago/retained/components/auth/OrgReauthenticationPrompt';
import { Icon } from '../../components/icon/icon';
import { SettingsGroup, SettingsRow, SettingsSection } from '../settings-screen/settings-screen';

const buttonClass = 'inline-flex h-8 items-center rounded-lg border border-hairline px-3 text-sm text-ink hover:bg-tint disabled:opacity-50';

type LockedDrives = { readonly locked: readonly LockedDrive[] };

/** The key the re-authentication prompt refreshes once the person has confirmed, so the section goes by itself. */
const LOCKED_DRIVES = '/api/drives/locked';

/**
 * The organization drives this sign-in may not open until the person confirms it is them (D-OW-45). GET /api/drives
 * leaves them out, so without this section they would vanish with no reason given. Unlock opens the prompt the shell
 * already mounts.
 *
 * The confirmation can also finish in another tab, by the emailed link. This tab then only sees a drive leave the
 * locked list when it is read again, so that is when the main list is read again too.
 */
export function LockedDrives() {
  const { data, error, isValidating, mutate } = useSWR<LockedDrives>(LOCKED_DRIVES, (url: string) => fetchJSON<LockedDrives>(url));
  const report = useOrgReauthStore((state) => state.report);
  const refreshDrives = useDriveStore((state) => state.refreshDrives);
  const wasLocked = useRef<readonly string[]>([]);

  useEffect(() => {
    if (data === undefined) return;
    const now = data.locked.map((drive) => drive.driveId);
    const unlocked = wasLocked.current.some((id) => !now.includes(id));
    wasLocked.current = now;
    if (unlocked) void refreshDrives();
  }, [data, refreshDrives]);

  if (data === undefined && error !== undefined) {
    return (
      <div role="status" className="flex items-center gap-3 text-sm text-ink-muted">
        Couldn’t check for drives your organization has locked.
        <button type="button" disabled={isValidating} onClick={() => void mutate()} className={buttonClass}>
          Try again
        </button>
      </div>
    );
  }

  const locked = data?.locked ?? [];
  if (locked.length === 0) return null;

  return (
    <SettingsSection title="Locked" description="Your organization needs you to confirm it is you before these open.">
      <SettingsGroup label="Locked drives">
        {locked.map((drive) => (
          <SettingsRow
            key={drive.driveId}
            label={<span className="inline-flex items-center gap-2"><Icon name="lock" />{drive.driveName}</span>}
            hint={`${drive.orgName ?? 'Organization'} · ${drive.code === 'org_strong_sign_in_required' ? 'Use your passkey' : 'Sign in again'}`}
          >
            <button
              type="button"
              aria-label={`Unlock ${drive.driveName}`}
              onClick={() => report({ code: drive.code, orgId: drive.orgId })}
              className={buttonClass}
            >
              Unlock
            </button>
          </SettingsRow>
        ))}
      </SettingsGroup>
    </SettingsSection>
  );
}
