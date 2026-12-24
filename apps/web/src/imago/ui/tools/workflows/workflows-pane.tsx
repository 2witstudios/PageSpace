'use client';

import type { ReactNode } from 'react';
import { useSearchParams } from '@/imago/routing/navigation';
import Link from '@/imago/routing/link';
import { useRouter } from '@/imago/retained-adapters/navigation';
import { Icon } from '../../components/icon/icon';
import { useWorkflowList } from '@/imago/retained/components/workflows/workflow-data';
import {
  lastRunLabel,
  lastRunTone,
  scheduleText,
} from '@/imago/retained/components/workflows/workflow-view-model';
import type { Workflow } from '@/imago/retained/components/workflows/types';
import { renderToolPane, type ToolPaneProps } from '../../frame/tool-pane/tool-pane.render';
import { toolScreenHref } from '../../frame/tool-pane/tool-screen';
import { dispatch, transactions } from '../../store/transactions';
import {
  lastRunBadgeClass,
  newWorkflowClass,
  workflowRowClass,
  workflowRowHeadClass,
  workflowRowMetaClass,
  workflowRowNameClass,
  workflowsPaneMessageClass,
} from './workflows-pane-class';

function WorkflowRow({ driveId, workflow, selected }: { readonly driveId: string; readonly workflow: Workflow; readonly selected: boolean }) {
  return (
    <Link
      href={toolScreenHref(driveId, 'workflows', `?id=${encodeURIComponent(workflow.id)}`)}
      aria-current={selected ? 'page' : undefined}
      className={workflowRowClass(selected)}
    >
      <span className={workflowRowHeadClass}>
        <span className={workflowRowNameClass}>{workflow.name}</span>
        <span className={lastRunBadgeClass(lastRunTone(workflow.lastRun))}>{lastRunLabel(workflow.lastRun)}</span>
      </span>
      <span className={workflowRowMetaClass}>
        cron · {scheduleText(workflow.cronExpression)}
      </span>
    </Link>
  );
}

/** The Workflows tool's pane (C-Drive-Workflows): the drive's scheduled workflows; a row opens it on the Workflows screen (?id=). */
export function WorkflowsPane({ driveId, ...chrome }: ToolPaneProps): ReactNode {
  const router = useRouter();
  const selectedId = useSearchParams().get('id');
  const { data, error, isLoading } = useWorkflowList(driveId);

  let rows: ReactNode;
  if (error) rows = <p className={workflowsPaneMessageClass}>Could not load workflows.</p>;
  else if (isLoading || data === undefined) rows = <p className={workflowsPaneMessageClass}>Loading workflows…</p>;
  else if (data.length === 0) rows = <p className={workflowsPaneMessageClass}>No workflows yet.</p>;
  else {
    rows = data.map((workflow) => (
      <WorkflowRow key={workflow.id} driveId={driveId} workflow={workflow} selected={workflow.id === selectedId} />
    ));
  }

  return renderToolPane({
    ...chrome,
    title: 'Workflows',
    actions: (
      <button
        type="button"
        className={newWorkflowClass}
        onClick={() => {
          dispatch(transactions.foldImago, undefined);
          router.push(toolScreenHref(driveId, 'workflows', '?new=1'));
        }}
      >
        <Icon name="plus" />
        New
      </button>
    ),
    children: rows,
  });
}
