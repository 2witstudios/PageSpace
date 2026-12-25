'use client';

import type { ReactNode } from 'react';
import useSWR from 'swr';
import { renderDriveMark } from '../../components/drive-mark/drive-mark.render';
import { DRIVES, drivesFrom, type DriveSummary } from './drives';
import { useHomeDriveId } from './home-drive-context';
import { chooseDrive, type ScopedSection } from './section-scope';
import { useSidebarControl } from '../list-pane/sidebar-controls';
import { renderIcon } from '../../components/icon/icon.render';
import { ObjectMenuRow } from '../../components/object-menu/object-menu-row';
import { DriveObjectMenu } from './drive-menu';
import { driveBodyClass, driveChevronClass, driveMarkFillClass, driveMarkShapeClass, driveRowClass, driveToggleClass } from './drive-list-class';

/** Where choosing a drive from its menu goes: the section in that drive, now the viewer's choice. */
export const driveSectionHref = (driveId: string, section: ScopedSection): string =>
  chooseDrive(`/${encodeURIComponent(driveId)}/${section}`, driveId);

/** What is open in the middle, and the drive it belongs to. */
export type OpenObject = { readonly driveId: string; readonly id: string };

const OPEN = 'open';

/**
 * Whether a drive's row is open: as the viewer left it, and otherwise when it holds what is open in
 * the middle. A row closed over one object opens again for another.
 */
export const driveRowOpen = (kept: string, driveId: string, object: OpenObject | null): boolean =>
  kept === OPEN || (object?.driveId === driveId && kept !== `closed:${object.id}`);

export type DriveBranchProps = {
  readonly drive: DriveSummary;
  readonly section: ScopedSection;
  readonly object: OpenObject | null;
  readonly roomy: boolean;
  /** Ahead of the row's ⋯: what can be made in that drive. */
  readonly action?: ReactNode;
  /** What the drive holds, asked for only once its row is open. */
  readonly body: () => ReactNode;
};

/**
 * One drive in a section's All drives list: its row opens and closes it in place, and the viewer
 * stays in All drives. Its ⋯ (IMX-6.2) also opens on right-click, long-press, Shift+F10 and the
 * menu key.
 */
export function DriveBranch({ drive, section, object, roomy, action = null, body }: DriveBranchProps) {
  const [kept, keep] = useSidebarControl(`${section}:drive:${drive.id}`, '');
  const open = driveRowOpen(kept, drive.id, object);
  return (
    <div role="group" aria-label={drive.name}>
      <ObjectMenuRow className={driveRowClass(roomy)}>
        <button type="button" className={driveToggleClass} aria-expanded={open} onClick={() => keep(open ? `closed:${object?.id ?? ''}` : OPEN)}>
          <span className={driveChevronClass(open)}>{renderIcon({ name: 'chevronDown', size: 12 })}</span>
          {renderDriveMark({ drive, shape: driveMarkShapeClass, fill: driveMarkFillClass })}
          <span className="min-w-0 flex-1 truncate text-left">{drive.name}</span>
        </button>
        {action}
        <DriveObjectMenu drive={drive} openHref={driveSectionHref(drive.id, section)} />
      </ObjectMenuRow>
      {open ? <div className={driveBodyClass}>{body()}</div> : null}
    </div>
  );
}

/** A section's All drives list: every drive the viewer can reach, Home first, as `row` draws it. */
export function DriveList({ filter = '', row }: {
  /** Narrows the drives by name. */
  readonly filter?: string;
  readonly row: (drive: DriveSummary) => ReactNode;
}) {
  const { data } = useSWR<unknown>(DRIVES);
  const homeDriveId = useHomeDriveId();
  const needle = filter.trim().toLowerCase();
  return (drivesFrom(data, homeDriveId) ?? []).filter((drive) => drive.name.toLowerCase().includes(needle)).map(row);
}
