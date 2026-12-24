'use client';

import Link from '@/imago/routing/link';
import { useState, type ReactNode } from 'react';
import { usePage } from '../page-object/page-object';
import { usePageTrail } from '../../tasks/use-tasks/use-tasks';
import { renderIcon } from '../../components/icon/icon.render';
import { headControlClass } from '../../frame/controls/controls-class';
import { pageTabOf } from '../../frame/tabs/tab-label';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';
import { ShareDialog } from '@/imago/retained/components/layout/middle-content/content-header/page-settings/ShareDialog';
import { PageViewers } from '@/imago/retained/components/common/PageViewers';
import { usePagePresence } from '@/imago/retained/hooks/usePagePresence';
import { PageActionsMenu } from '../page-actions/page-actions';
import type { PageActionDialog } from '../page-actions/page-actions-model';
import { usePageTools } from '../page-tools/page-tools';
import { PageHeadDialogs, openAddChild } from './page-head-dialogs';
import { crumbsOf, driveIdOf, isCollaborative } from './page-head-model';
import { crumbClass, crumbLinkClass, crumbSeparatorClass, crumbsClass, pageHeadClass } from './page-head-class';

export type PageHeadProps = {
  readonly pageId: string;
  /** Show sidebar, while the pane is closed. */
  readonly leading: ReactNode;
  /** The Ask pill (Imago collapsed) and Close page. */
  readonly trailing: ReactNode;
  /** Void action: also told of the dialog a "…" item opens (the head opens it itself). */
  readonly onDialog?: (dialog: PageActionDialog) => void;
};

/**
 * The page head (SPEC v3.3): [Show sidebar] · the path · presence (collaborative pages) ·
 * Share · "…" · [Ask] · divider · Close page. It is the page's only header: the body keeps a
 * big title only where the board does (documents). Its one "…" holds the page's actions and its
 * tools (Version history, Publish, Format, Export, Print).
 */
export function PageHead({ pageId, leading, trailing, onDialog }: PageHeadProps) {
  const { data } = usePage(pageId);
  const [dialog, setDialog] = useState<PageActionDialog | null>(null);
  const openDialog = (next: PageActionDialog) => {
    onDialog?.(next);
    if (next === 'add-child') openAddChild(pageId);
    else setDialog(next);
  };
  const page = pageTabOf(data);
  const driveId = driveIdOf(data);
  const { trail } = usePageTrail(pageId);
  // Joining the page's presence room was classic's header's job; the head keeps it.
  usePagePresence(pageId);
  const tools = usePageTools(pageId);
  const crumbs = crumbsOf(trail, pageId, page?.type ?? null, driveId);
  return (
    <header className={pageHeadClass}>
      {leading}
      <ol aria-label="Path" className={crumbsClass}>
        {crumbs.map((crumb, index) => (
          <li key={crumb.id} className="flex min-w-0 items-center gap-1">
            {index === 0 ? null : (
              <span aria-hidden="true" className={crumbSeparatorClass}>
                ›
              </span>
            )}
            {crumb.href === null ? (
              <span className={crumbClass(crumb.current)} aria-current={crumb.current ? 'page' : undefined}>
                {crumb.label}
              </span>
            ) : (
              <Link href={crumb.href} prefetch={false} className={crumbLinkClass}>
                {crumb.label}
              </Link>
            )}
          </li>
        ))}
      </ol>
      <span className="flex flex-none items-center gap-1 pl-2">
        {page !== null && isCollaborative(page.type) ? (
          <RetainedSurface fill={false}>
            <PageViewers pageId={pageId} size="sm" />
          </RetainedSurface>
        ) : null}
        <span className="share-trigger">
          <RetainedSurface fill={false}>
            <ShareDialog pageId={pageId} />
          </RetainedSurface>
        </span>
        {page === null || driveId === null ? null : (
          <PageActionsMenu
            driveId={driveId}
            pageId={pageId}
            onDialog={openDialog}
            tools={tools.menu}
            trigger={
              <button type="button" className={headControlClass} aria-label="Page actions" title="Page actions">
                {renderIcon({ name: 'more', size: 15 })}
              </button>
            }
          />
        )}
        {trailing}
      </span>
      {tools.element}
      {driveId === null ? null : (
        <PageHeadDialogs pageId={pageId} driveId={driveId} dialog={dialog} onClose={() => setDialog(null)} />
      )}
    </header>
  );
}
