'use client';

import { useEffect, type ReactNode } from 'react';
import { ListPane } from '../../frame/list-pane/list-pane';
import { useSidebarControl } from '../../frame/list-pane/sidebar-controls';
import type { PaneVariant } from '../../frame/list-pane/list-pane-class';
import { usePhone } from '../../frame/viewport/use-viewport-tier';
import { renderIcon } from '../../components/icon/icon.render';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';
import PageTree from '@/imago/retained/components/layout/left-sidebar/page-tree/PageTree';
import { useUIStore } from '@/imago/retained/stores/useUIStore';
import { useDriveStore } from '@/hooks/useDrive';
import { useTouchDevice } from '@/hooks/useTouchDevice';
import { useFavorites } from '../favorites/favorites';
import { ageLabel, drivePageHref, useRecents } from '../recents/recents';
import { PaneDmRow, PaneGroup, PaneRow } from './pane-groups';
import { DriveBranch, DriveList, type OpenObject } from '../../frame/drives/drive-list';
import { withAllDrives } from '../../frame/drives/section-scope';
import { useDriveNames } from '../../frame/drives/use-drive-names';
import { renderNewPageButton } from './files-pane.render';
import { FoundPages } from './found-pages';

export type FilesPaneProps = {
  readonly driveId: string | null;
  readonly createDriveId: string | null;
  readonly scope: ReactNode;
  readonly selectedPageId: string | null;
  /** The open page and its drive, whose row is open for it in All drives. */
  readonly object?: OpenObject | null;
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
 * Close sidebar; "Search pages"; then Favorites (this drive's favorite pages, and favorited DMs, which are in no drive), Recents (with
 * their ages) and Pages, classic's page tree reused as it is, each group folding under its
 * label. In All drives, Favorites and Recents are every drive's, each naming its drive, and Pages
 * is one tree with the drives at its top, each loaded when it is opened; the search finds pages
 * in all of them. On a phone (its own screen, or the drawer's
 * list) and on any touch screen (an iPad too) the rows are 44px, a finger's target.
 */
export function FilesPane({ driveId, createDriveId, scope, selectedPageId, object = null, variant, title, leading, trailing }: FilesPaneProps) {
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
  const now = new Date();
  const mayCreateIn = (id: string | null) => drives.find((drive) => drive.id === id)?.canCreatePages === true;
  const canCreate = mayCreateIn(createDriveId);
  const needle = filter.trim().toLowerCase();
  const searching = allDrives && needle !== '';
  const namesADrive = [...(driveNames?.values() ?? [])].some((name) => name.toLowerCase().includes(needle));
  const actions = renderNewPageButton({ create: (anchor) => useUIStore.getState().openQuickCreate(null, anchor), disabled: !canCreate });
  const body = (
    <>
      <label className={filterClass}>
        {renderIcon({ name: 'search', size: 14 })}
        <input
          aria-label="Search pages"
          placeholder={allDrives ? 'Search pages in all drives' : 'Search pages'}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          className="min-w-0 flex-1 border-0 bg-transparent text-sm text-ink outline-none"
        />
      </label>
      {favorites.length === 0 || searching ? null : (
        <PaneGroup label="Favorites" stateKey={`${controlsKey}:Favorites`}>
          {favorites.map((page) => page.kind === 'dm' ? (
            <PaneDmRow key={page.id} dm={page} driveId={driveId} roomy={roomy} />
          ) : (
            <PaneRow key={page.id} driveId={page.driveId} pageId={page.id} href={withAllDrives(drivePageHref(page.driveId, page.id), allDrives)} title={page.title} type={page.type} current={page.id === selectedPageId} meta={driveName(page.driveId)} roomy={roomy} />
          ))}
        </PaneGroup>
      )}
      {/* The phone sidebar has Recent over every section's list. */}
      {recents.length === 0 || searching || variant === 'drawer' ? null : (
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
              meta={[driveName(page.driveId), ageLabel(page.viewedAt, now)].filter(Boolean).join(' · ')}
              roomy={roomy}
            />
          ))}
        </PaneGroup>
      )}
      {searching ? <FoundPages query={filter} selectedPageId={selectedPageId} roomy={roomy} driveName={driveName} /> : null}
      {searching && !namesADrive ? null : driveId === null ? (
        <PaneGroup label={searching ? 'Drives' : 'Pages'} stateKey={`${controlsKey}:Pages`}>
          <DriveList filter={filter} row={(drive) => (
            <DriveBranch
              key={drive.id}
              drive={drive}
              section="files"
              object={object}
              roomy={roomy}
              action={renderNewPageButton({
                label: `New page in ${drive.name}`,
                create: (anchor) => useUIStore.getState().openQuickCreate(null, anchor, drive.id),
                disabled: !mayCreateIn(drive.id),
              })}
              body={() => (
                <RetainedSurface fill={false} className="bg-transparent">
                  <PageTree driveId={drive.id} roomyRows={roomy} nested />
                </RetainedSurface>
              )}
            />
          )} />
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
