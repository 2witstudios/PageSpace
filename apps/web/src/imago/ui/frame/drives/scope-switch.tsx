'use client';

import { useRouter } from '@/imago/routing/navigation';
import useSWR from 'swr';
import { ChoiceMenu } from '../../components/popover/menu';
import { renderIcon } from '../../components/icon/icon.render';
import { useLastDrive } from './browsing-scope';
import { DRIVES, drivesFrom, lastDriveOf, switchDriveHref, switchScopeHref } from './drives';
import { useHomeDriveId } from './home-drive-context';
import type { Stage } from '../stage/stage';
import { dispatch, transactions } from '../../store/transactions';
import { useDriveSwitcher } from './use-drive-switcher';
import { chipClass, chipGroupClass, chipMoreClass } from './scope-switch-class';

/**
 * The drive choice, beside a section's title: a press goes between All drives and the last drive,
 * and the arrow opens the drive tile's picker for any other.
 */
export function ScopeSwitch({ stage, driveId }: { readonly stage: Stage; readonly driveId: string | null }) {
  const { data } = useSWR<unknown>(DRIVES);
  const homeDriveId = useHomeDriveId();
  const router = useRouter();
  const switcher = useDriveSwitcher();
  const drives = drivesFrom(data, homeDriveId) ?? [];
  const nameOf = (id: string) => drives.find((drive) => drive.id === id)?.name ?? 'This drive';
  const last = lastDriveOf(drives, useLastDrive());
  const showing = driveId === null ? 'All drives' : nameOf(driveId);
  const other = driveId === null ? last : null;
  const flips = driveId !== null || last !== null;
  const flip = () => {
    // Home's calendar keeps its path between Home and All drives, so the pick folds a floating Imago itself.
    dispatch(transactions.foldImago, undefined);
    router.push(switchScopeHref(stage, other, homeDriveId));
  };
  return (
    <span className={chipGroupClass}>
      <button
        type="button"
        className={chipClass}
        aria-label={`Showing ${driveId === null ? 'all drives' : showing}`}
        title={flips ? `Switch to ${other === null ? 'all drives' : nameOf(other)}` : undefined}
        onClick={flips ? flip : switcher.toggle}
      >
        <span className="min-w-0 truncate">{showing}</span>
      </button>
      <button type="button" className={chipMoreClass} aria-label="Choose a drive" aria-haspopup="dialog" aria-expanded={switcher.open} onClick={switcher.toggle}>
        {renderIcon({ name: 'chevronDown', size: 12 })}
      </button>
      {switcher.dialog}
    </span>
  );
}

/**
 * Which drive a one-drive place (its settings, members, workflows or trash) is showing. Picking
 * another opens the same place there; the viewer's own drive choice stays as it was.
 */
export function PlaceDrive({ stage }: { readonly stage: Stage }) {
  const { data } = useSWR<unknown>(DRIVES);
  const homeDriveId = useHomeDriveId();
  const router = useRouter();
  const drives = drivesFrom(data, homeDriveId) ?? [];
  const name = drives.find((drive) => drive.id === stage.driveId)?.name ?? 'This drive';
  return (
    <ChoiceMenu
      label="Drive"
      value={stage.driveId ?? ''}
      options={drives.map((drive) => ({ value: drive.id, label: drive.name }))}
      choose={(next) => router.push(switchDriveHref(stage, next))}
      trigger={
        <button type="button" className={`${chipClass} text-ink`} aria-label={`Drive: ${name}`}>
          <span className="min-w-0 truncate">{name}</span>
          {renderIcon({ name: 'chevronDown', size: 12 })}
        </button>
      }
    />
  );
}
