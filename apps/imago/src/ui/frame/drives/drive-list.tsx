'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import useSWR from 'swr';
import { renderDriveMark } from '../../components/drive-mark/drive-mark.render';
import { DRIVES, drivesFrom, type DriveSummary } from './drives';
import { useHomeDriveId } from './home-drive-context';
import type { ScopedSection } from './section-scope';

const rowClass = 'flex h-pane-row items-center gap-2 rounded-md px-2 text-sm text-ink no-underline hover:bg-fill hover:no-underline';

const markShapeClass = 'flex size-5 flex-none items-center justify-center rounded-md text-2xs font-bold';
const markFillClass = 'bg-fill text-ink-muted';

export type DriveListRenderProps = {
  readonly drives: readonly DriveSummary[];
  readonly section: ScopedSection;
};

/** The drives as rows, each opening the section in that drive. */
export function renderDriveList({ drives, section }: DriveListRenderProps): ReactNode {
  return drives.map((drive) => (
    <Link
      key={drive.id}
      href={`/${encodeURIComponent(drive.id)}/${section}`}
      prefetch={true}
      className={rowClass}
    >
      {renderDriveMark({ drive, shape: markShapeClass, fill: markFillClass })}
      <span className="min-w-0 flex-1 truncate">{drive.name}</span>
    </Link>
  ));
}

/**
 * A section's All drives list where the section is a tree: rather than every drive's tree at
 * once, the drives to pick from. Picking one opens the section in that drive, scoped to it.
 */
export function DriveList({ section, filter = '' }: {
  readonly section: ScopedSection;
  /** Narrows the drives by name. */
  readonly filter?: string;
}) {
  const { data } = useSWR<unknown>(DRIVES);
  const homeDriveId = useHomeDriveId();
  const needle = filter.trim().toLowerCase();
  const drives = (drivesFrom(data, homeDriveId) ?? []).filter(
    (drive) => needle === '' || drive.name.toLowerCase().includes(needle),
  );
  return renderDriveList({ drives, section });
}
