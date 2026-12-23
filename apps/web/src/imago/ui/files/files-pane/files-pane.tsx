'use client';

import { useImagoPageId } from '../../chat/use-chat-data/use-chat-data';
import { useEffect, type ReactNode } from 'react';
import { ListPane } from '../../frame/list-pane/list-pane';
import { useSidebarControl } from '../../frame/list-pane/sidebar-controls';
import type { PaneVariant } from '../../frame/list-pane/list-pane-class';
import { usePhone } from '../../frame/viewport/use-viewport-tier';
import { renderIcon } from '../../components/icon/icon.render';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';
import PageTree from '@/imago/retained/components/layout/left-sidebar/page-tree/PageTree';
import { useUIStore } from '@/imago/retained/stores/useUIStore';
import { useDriveStore } from '@/imago/retained/hooks/useDrive';
import { useTouchDevice } from '@/imago/retained/hooks/useTouchDevice';
import { useFavorites } from '../favorites/favorites';
import { ageLabel, drivePageHref, useRecents } from '../recents/recents';
import { PaneGroup, PaneRow } from './pane-groups';
import { DriveList } from '../../frame/drives/drive-list';
import { withAllDrives } from '../../frame/drives/section-scope';
import { useDriveNames } from '../../frame/drives/use-drive-names';
import { renderNewPageButton } from './files-pane.render';

export type FilesPaneProps = {
  readonly driveId: string | null;
  readonly createDriveId: string | null;
  readonly scope: ReactNode;
  readonly selectedPageId: string | null;
  readonly variant: PaneVariant;
  readonly title: string;
  /** The phone screen's Open sidebar, ahead of the title. */
  readonly leading?: ReactNode;
  /** The phone screen's Ask, after New page. */
  readonly trailing?: ReactNode;
};

/** The 32px filter field at the top of the pane (SPEC v3: radius 8, fill). */
const filterClass = 'mx-px mb-2 flex h-filter flex-none items-center gap-2 rounded-md bg-fill px-3 text-ink-faint';

/**
 * The Files pane (IMC-1.8, SPEC v3 "Pane (Files tree pane)"): head "Files" with New page and
 * Close sidebar; "Search pages"; then Favorites (this drive's favorite pages), Recents (with
 * their ages) and Pages, classic's page tree reused as it is, each group folding under its
 * label. Switched to All drives, Favorites and Recents are every drive's, each naming its drive,
 * and Pages gives way to the drives to pick from. On a phone (its own screen, or the drawer's
 * list) and on any touch screen (an iPad too) the rows are 44px, a finger's target.
 */
export function FilesPane({ driveId, createDriveId, scope, selectedPageId, variant, title, leading, trailing }: FilesPaneProps) {
  const phone = usePhone();
  const touch = useTouchDevice();
  const roomy = phone || touch;
  const drives = useDriveStore((state) => state.drives);
  const fetchDrives = useDriveStore((state) => state.fetchDrives);
  useEffect(() => {
    void fetchDrives();
  }, [fetchDrives]);
  const allDrives = driveId === null;
  const controlsKey = `files:${allDrives ? 'all' : driveId}`;
  const [filter, setFilter] = useSidebarControl(`${controlsKey}:filter`, '');
  const driveNames = useDriveNames(allDrives);
  const favorites = useFavorites(driveId);
  const recents = useRecents(driveId, 3);
  const driveName = (id: string): string | undefined => driveNames?.get(id);
  const imagoPageId = useImagoPageId();
  const now = new Date();
  const canCreate = drives.find((drive) => drive.id === createDriveId)?.canCreatePages === true;
  const actions = renderNewPageButton({ create: (anchor) => useUIStore.getState().openQuickCreate(null, anchor), disabled: !canCreate });
  const body = (
    <>
      <label className={filterClass}>
        {renderIcon({ name: 'search', size: 14 })}
        <input
          aria-label={allDrives ? 'Search drives' : 'Search pages'}
          placeholder={allDrives ? 'Search drives' : 'Search pages'}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          className="min-w-0 flex-1 border-0 bg-transparent text-sm text-ink outline-none"
        />
      </label>
      {favorites.length === 0 ? null : (
        <PaneGroup label="Favorites" stateKey={`${controlsKey}:Favorites`}>
          {favorites.map((page) => (
            <PaneRow key={page.id} driveId={page.driveId} pageId={page.id} href={withAllDrives(drivePageHref(page.driveId, page.id), allDrives)} title={page.title} type={page.type} current={page.id === selectedPageId} imago={page.id === imagoPageId} meta={driveName(page.driveId)} roomy={roomy} />
          ))}
        </PaneGroup>
      )}
      {recents.length === 0 ? null : (
        <PaneGroup label="Recents" stateKey={`${controlsKey}:Recents`}>
          {recents.map((page) => (
            <PaneRow
              key={page.id}
              driveId={page.driveId}
              pageId={page.id}
              href={withAllDrives(drivePageHref(page.driveId, page.id), allDrives)}
              title={page.title}
              type={page.type}
              current={page.id === selectedPageId}
              imago={page.id === imagoPageId}
              meta={[driveName(page.driveId), ageLabel(page.viewedAt, now)].filter(Boolean).join(' · ')}
              roomy={roomy}
            />
          ))}
        </PaneGroup>
      )}
      {driveId === null ? (
        <PaneGroup label="Drives" stateKey={`${controlsKey}:Drives`}>
          <DriveList section="files" filter={filter} />
        </PaneGroup>
      ) : (
        <PaneGroup label="Pages" stateKey={`${controlsKey}:Pages`}>
          <RetainedSurface fill={false} className="bg-transparent">
            <PageTree driveId={driveId} searchQuery={filter} roomyRows={roomy} />
          </RetainedSurface>
        </PaneGroup>
      )}
    </>
  );
  return (
    <ListPane section="files" variant={variant} title={title} actions={actions} scope={scope} leading={leading} trailing={trailing}>
      {body}
    </ListPane>
  );
}
