'use client';

import { useRouter } from '@/imago/routing/navigation';
import useSWR from 'swr';
import { ChoiceMenu } from '../../components/popover/menu';
import { renderIcon } from '../../components/icon/icon.render';
import { DRIVES, drivesFrom, switchScopeHref } from './drives';
import { useHomeDriveId } from './home-drive-context';
import type { Stage } from '../stage/stage';
import { dispatch, transactions } from '../../store/transactions';

const chipClass =
  'flex h-6 min-w-0 shrink items-center gap-1 rounded-md border-0 bg-transparent px-2 text-xs font-medium text-ink-muted hover:bg-fill hover:text-ink';

export function ScopeSwitch({ stage, driveId }: { readonly stage: Stage; readonly driveId: string | null }) {
  const { data } = useSWR<unknown>(DRIVES);
  const homeDriveId = useHomeDriveId();
  const router = useRouter();
  const drives = drivesFrom(data, homeDriveId) ?? [];
  const driveName = drives.find((drive) => drive.id === driveId)?.name ?? 'This drive';
  const label = driveId === null ? 'All drives' : driveName;
  const value = driveId ?? '';
  return (
    <ChoiceMenu
      label="Show"
      value={value}
      options={[{ value: '', label: 'All drives' }, ...drives.map((drive) => ({ value: drive.id, label: drive.name }))]}
      choose={(next) => {
        if (next === value) return;
        // Home's calendar keeps its path between Home and All drives, so the pick folds a floating Imago itself.
        dispatch(transactions.foldImago, undefined);
        router.push(switchScopeHref(stage, next || null, homeDriveId));
      }}
      trigger={
        <button type="button" className={chipClass} aria-label={`Showing ${driveId === null ? 'all drives' : driveName}`}>
          <span className="min-w-0 truncate">{label}</span>
          {renderIcon({ name: 'chevronDown', size: 12 })}
        </button>
      }
    />
  );
}
