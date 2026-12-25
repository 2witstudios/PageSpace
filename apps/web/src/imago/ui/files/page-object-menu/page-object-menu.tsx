'use client';

import { useState } from 'react';
import { objectMenuLabel } from '../../components/object-menu/object-menu-model';
import { useRowMenuState } from '../../components/object-menu/object-menu-row';
import { ObjectMenuTrigger } from '../../components/object-menu/object-menu';
import { PageActionsMenu } from '../page-actions/page-actions';
import type { PageActionDialog } from '../page-actions/page-actions-model';
import { usePageTools } from '../page-tools/page-tools';
import { PageHeadDialogs, openAddChild } from '../page-head/page-head-dialogs';

export type PageObjectMenuProps = {
  readonly driveId: string;
  readonly pageId: string;
  /** The page's title as the row shows it: names the ⋯ before the page loads. */
  readonly title: string;
};

type Engaged = PageObjectMenuProps & { readonly open: boolean; readonly setOpen: (open: boolean) => void };

/**
 * The row's menu once opened: the head's page tools (Version history, Publish) and the dialogs
 * its items open, mounted for this one page. They outlive the menu, so they stay mounted.
 */
function EngagedPageMenu({ driveId, pageId, title, open, setOpen }: Engaged) {
  const tools = usePageTools(pageId);
  const [dialog, setDialog] = useState<PageActionDialog | null>(null);
  const onDialog = (next: PageActionDialog) => {
    if (next === 'add-child') openAddChild(pageId, driveId);
    else setDialog(next);
  };
  return (
    <>
      <PageActionsMenu
        driveId={driveId}
        pageId={pageId}
        surface="row"
        open={open}
        onOpenChange={setOpen}
        onDialog={onDialog}
        tools={tools.menu}
        triggerLabel={objectMenuLabel(title)}
      />
      {tools.element}
      <PageHeadDialogs pageId={pageId} driveId={driveId} dialog={dialog} onClose={() => setDialog(null)} />
    </>
  );
}

/**
 * A page row's object menu (IMX-6.1, 6.3): its ⋯ and, inside an ObjectMenuRow, right-click,
 * long-press, Shift+F10 and the menu key, with the page head's full action set. Until first
 * opened it is only the ⋯, so a list of rows loads nothing per row; once opened it mounts the
 * page's tools and dialogs and keeps them.
 */
export function PageObjectMenu({ driveId, pageId, title }: PageObjectMenuProps) {
  const { open, setOpen } = useRowMenuState();
  const [engaged, setEngaged] = useState(false);
  if (engaged || open) {
    if (!engaged) setEngaged(true);
    return <EngagedPageMenu driveId={driveId} pageId={pageId} title={title} open={open} setOpen={setOpen} />;
  }
  return <ObjectMenuTrigger label={objectMenuLabel(title)} onClick={() => setOpen(true)} />;
}
