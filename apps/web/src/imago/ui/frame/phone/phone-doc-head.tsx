'use client';

import { useState, type ReactNode } from 'react';
import { renderIcon } from '../../components/icon/icon.render';
import { usePage } from '../../files/page-object/page-object';
import { PageActionsMenu } from '../../files/page-actions/page-actions';
import type { PageActionDialog } from '../../files/page-actions/page-actions-model';
import { PageHeadDialogs, openAddChild } from '../../files/page-head/page-head-dialogs';
import { usePageTools } from '../../files/page-tools/page-tools';
import { driveIdOf, isCollaborative } from '../../files/page-head/page-head-model';
import { usePageTrail } from '../../tasks/use-tasks/use-tasks';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';
import { PageViewers } from '@/imago/retained/components/common/PageViewers';
import { usePagePresence } from '@/imago/retained/hooks/usePagePresence';
import type { Stage } from '../stage/stage';
import { pageTabOf } from '../tabs/tab-label';
import { useOpenTabs } from '../tabs/use-open-tabs';
import { phoneHeadControlClass } from './phone-head-class';
import { renderPhoneDocHead } from './phone-doc-head.render';
import { PhoneOpenPages } from './phone-open-pages';

export type PhoneDocHeadProps = {
  readonly stage: Stage;
  readonly pageId: string;
  /** The drive whose tabs these are. */
  readonly driveKey: string;
  /** Open sidebar, in the leading slot. */
  readonly leading?: ReactNode;
  /** Ask, at the end; the shell leaves it out on a page with its own composer. */
  readonly ask?: ReactNode;
};

/**
 * The phone page head bound to the page API, the page trail, presence and the drive's open
 * tabs. The open-pages sheet opens from its count button.
 */
export function PhoneDocHead({ stage, pageId, driveKey, leading = null, ask = null }: PhoneDocHeadProps): ReactNode {
  const { data } = usePage(pageId);
  const page = pageTabOf(data);
  const driveId = driveIdOf(data);
  const { trail } = usePageTrail(pageId);
  usePagePresence(pageId);
  const tools = usePageTools(pageId);
  const open = useOpenTabs(stage, driveKey);
  const [sheet, setSheet] = useState(false);
  const [dialog, setDialog] = useState<PageActionDialog | null>(null);
  const settled = trail?.at(-1)?.id === pageId;
  const parent = settled ? (trail?.at(-2)?.title ?? null) : null;
  const openDialog = (next: PageActionDialog) => {
    if (next === 'add-child') openAddChild(pageId);
    else setDialog(next);
  };
  return (
    <>
      {renderPhoneDocHead({
        leading,
        parent,
        title: page?.title ?? (settled ? (trail?.at(-1)?.title ?? '') : ''),
        presence:
          page !== null && isCollaborative(page.type) ? (
            <RetainedSurface fill={false}>
              <PageViewers pageId={pageId} size="sm" />
            </RetainedSurface>
          ) : null,
        count: open.tabs.length,
        onOpenPages: () => setSheet(true),
        actions:
          page === null || driveId === null ? null : (
            <PageActionsMenu
              driveId={driveId}
              pageId={pageId}
              onDialog={openDialog}
              tools={tools.menu}
              trigger={
                <button type="button" className={phoneHeadControlClass} aria-label="Page actions">
                  {renderIcon({ name: 'more', size: 18 })}
                </button>
              }
            />
          ),
        ask,
      })}
      {tools.element}
      {driveId === null ? null : <PageHeadDialogs pageId={pageId} driveId={driveId} dialog={dialog} onClose={() => setDialog(null)} />}
      {sheet ? <PhoneOpenPages open={open} onDismiss={() => setSheet(false)} /> : null}
    </>
  );
}
