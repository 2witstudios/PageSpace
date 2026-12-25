'use client';

import { useApiClient } from '@/imago/api/swr-provider';
import { withAllDrives } from '../../frame/drives/section-scope';
import { searchPath } from '../../palette/palette-search/palette-search';
import { usePaletteSearch } from '../../palette/use-palette-search/use-palette-search';
import { drivePageHref } from '../recents/recents';
import { PaneGroup, PaneRow } from './pane-groups';

export type FoundPagesProps = {
  readonly query: string;
  readonly selectedPageId: string | null;
  readonly roomy: boolean;
  readonly driveName: (driveId: string) => string | undefined;
};

/** The pages the query finds in every drive, from the search ⌘K uses: the server lists only what the viewer may open. */
export function FoundPages({ query, selectedPageId, roomy, driveName }: FoundPagesProps) {
  const search = usePaletteSearch(searchPath({ query, driveId: null, allDrives: true }), { client: useApiClient() });
  const note = search.status === 'error' ? 'Could not search. Try again.'
    : search.status !== 'done' ? 'Searching…'
    : search.results.length === 0 ? 'No pages found' : null;
  return (
    <PaneGroup label="Found">
      {note === null ? null : <p role="status" className="px-2 py-1 text-sm text-ink-muted">{note}</p>}
      {search.results.map((page) => (
        <PaneRow
          key={page.id}
          driveId={page.driveId}
          pageId={page.id}
          href={withAllDrives(drivePageHref(page.driveId, page.id), true)}
          title={page.title}
          type={page.pageType}
          current={page.id === selectedPageId}
          meta={driveName(page.driveId)}
          roomy={roomy}
        />
      ))}
    </PaneGroup>
  );
}
