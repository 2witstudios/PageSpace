'use client';

import Link from '@/imago/routing/link';
import type { ReactNode } from 'react';
import useSWR from 'swr';
import { renderDriveMark } from '../../components/drive-mark/drive-mark.render';
import { DRIVES, drivesFrom, type DriveSummary } from './drives';
import { useHomeDriveId } from './home-drive-context';
import type { ScopedSection } from './section-scope';
import { ObjectMenuRow } from '../../components/object-menu/object-menu-row';
import { DriveObjectMenu } from './drive-menu';
import { driveLinkClass, driveMarkFillClass, driveMarkShapeClass, driveRowClass } from './drive-list-class';

export type DriveListRenderProps = {
  readonly drives: readonly DriveSummary[];
  readonly section: ScopedSection;
};

/** Where a drive's row goes: the section in that drive. */
export const driveSectionHref = (driveId: string, section: ScopedSection): string => `/${encodeURIComponent(driveId)}/${section}`;

/**
 * The drives as rows, each opening the section in that drive, with its ⋯ (IMX-6.2) that also
 * opens on right-click, long-press, Shift+F10 and the menu key.
 */
export function renderDriveList({ drives, section }: DriveListRenderProps): ReactNode {
  return drives.map((drive) => {
    const href = driveSectionHref(drive.id, section);
    return (
      <ObjectMenuRow key={drive.id} className={driveRowClass}>
        <Link href={href} prefetch={true} className={driveLinkClass}>
          {renderDriveMark({ drive, shape: driveMarkShapeClass, fill: driveMarkFillClass })}
          <span className="min-w-0 flex-1 truncate">{drive.name}</span>
        </Link>
        <DriveObjectMenu drive={drive} openHref={href} />
      </ObjectMenuRow>
    );
  });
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
