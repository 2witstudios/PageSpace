'use client';

import { useState } from 'react';
import { useRouter } from '@/imago/routing/navigation';
import { useApiClient } from '@/imago/api/swr-provider';
import { createTaskList } from '@/imago/ui/files/create-file/create-file';
import { localToday } from '../task-meta/task-meta';
import { listProgress } from '../task-tree/task-tree';
import { useDriveTaskLists, useDriveTasks, useTaskList, useTaskViewCounts } from '../use-tasks/use-tasks';
import { withAllDrives } from '../../frame/drives/section-scope';
import { taskHref } from '../task-object/task-route';
import { DriveBranch, DriveList } from '../../frame/drives/drive-list';
import { ListGroup } from '../../components/list-group/list-group';
import { taskViews, taskViewHref } from '../task-views/task-views';
import { useDriveNames } from '../../frame/drives/use-drive-names';
import { groundSections } from '../tasks-ground/ground-rows';
import { groundEdits } from '../tasks-ground/ground-edits';
import { renderNewListButton, renderTaskGlance, renderTaskListRow, renderTaskViews, renderTasksPane } from './tasks-pane.render';
import { listMeta } from './list-meta';
import { tasksPaneMessageClass } from './tasks-pane-class';
import { usePhone } from '../../frame/viewport/use-viewport-tier';
import { useTouchDevice } from '@/hooks/useTouchDevice';
import { TaskSiblings, useTaskHolder } from './task-siblings';

export type TasksPaneProps = {
  readonly driveId: string;
  readonly sidebarDriveId: string | null;
  /** The open list's drive, whose row is open for it in All drives. */
  readonly objectDriveId?: string | null;
  /** The list open as the object, if any. */
  readonly selectedPageId: string | null;
  /** The smart view open as the object, if any. */
  readonly selectedViewId: string | null;
};

/** How many tasks the Needs attention glance shows before See all. */
const GLANCE_ROWS = 6;

/** Needs attention: the viewer's open tasks that are overdue or due this week, read from the same answer the Assigned view does. */
function TaskGlance({ driveId, sidebarDriveId }: Pick<TasksPaneProps, 'driveId' | 'sidebarDriveId'>) {
  const allDrives = sidebarDriveId === null;
  const { response, update, toggleAssignee } = useDriveTasks(sidebarDriveId, 'active', undefined);
  const [notice, setNotice] = useState<{ readonly at: string; readonly message: string } | null>(null);
  const driveNames = useDriveNames(allDrives);
  const today = localToday(new Date());
  const due = response === undefined
    ? undefined
    : groundSections(response.tasks, today, driveNames)
        .filter((section) => section.name !== 'Later')
        .flatMap((section) => section.rows);
  return renderTaskGlance({
    rows: due?.slice(0, GLANCE_ROWS),
    more: due === undefined ? 0 : Math.max(0, due.length - GLANCE_ROWS),
    // This week and Overdue are separate windows; Assigned to me holds both.
    moreHref: withAllDrives(taskViewHref(driveId, 'assigned'), allDrives),
    taskLink: (row) => withAllDrives(taskHref(row.driveId, row.pageId), allDrives),
    // Each row's priority, people and due date are set in place (IMX-6.13).
    edits: groundEdits(today, { update, toggleAssignee }, setNotice),
    notice,
  });
}

/**
 * The Tasks head's New list button. It makes an untitled task list at the drive's top and opens
 * it, where it can be renamed.
 */
export function NewTaskListAction({ driveId, sidebarDriveId }: Pick<TasksPaneProps, 'driveId' | 'sidebarDriveId'>) {
  const { retry } = useDriveTaskLists(driveId);
  const client = useApiClient();
  const router = useRouter();
  return renderNewListButton(() =>
    void createTaskList(client, driveId).then((page) => {
      retry();
      router.push(withAllDrives(taskHref(driveId, page.id), sidebarDriveId === null));
    }),
  );
}

type TaskListRowProps = {
  readonly driveId: string;
  readonly pageId: string;
  readonly title: string;
  readonly selected: boolean;
};

/**
 * One list's row. Its progress and meta read the same SWR entry the open list
 * does, so ticking a task in the Tree view moves this row too.
 */
function TaskListRow({ driveId, pageId, title, selected }: TaskListRowProps) {
  const { list } = useTaskList(pageId, title);
  return renderTaskListRow({
    driveId,
    pageId,
    href: taskHref(driveId, pageId),
    title,
    selected,
    progress: list === undefined ? undefined : listProgress(list),
    meta: list === undefined ? '' : listMeta(list, localToday(new Date())),
  });
}

/** One drive's task lists, under its row in All drives. */
function DriveTaskLists({ driveId, selectedPageId }: { readonly driveId: string; readonly selectedPageId: string | null }) {
  const { lists, error, retry } = useDriveTaskLists(driveId);
  if (lists === undefined) return renderTasksPane(error === undefined ? { state: 'loading' } : { state: 'error', retry });
  if (lists.length === 0) return <p className={tasksPaneMessageClass}>No task lists</p>;
  return lists.map((entry) => (
    <TaskListRow key={entry.pageId} driveId={driveId} pageId={entry.pageId} title={entry.title} selected={entry.pageId === selectedPageId} />
  ));
}

/**
 * The Tasks section's pane: the smart views with counts, then the drive's task lists with their
 * progress. In All drives, the views and glance read every drive and the lists sit under their
 * drives, each drive's asked for when it is opened.
 */
export function TasksPane({ driveId, sidebarDriveId, objectDriveId = null, selectedPageId, selectedViewId }: TasksPaneProps) {
  const allDrives = sidebarDriveId === null;
  const phone = usePhone();
  const roomy = useTouchDevice() || phone;
  const { lists, error, retry } = useDriveTaskLists(sidebarDriveId);
  const { counts } = useTaskViewCounts(driveId, allDrives);
  const holder = useTaskHolder(driveId, allDrives ? null : selectedPageId);
  const views = renderTaskViews({
    views: taskViews.map((entry) => ({
      id: entry.id,
      label: entry.label,
      dotClass: entry.dotClass,
      warn: entry.warn,
      count: counts?.[entry.id],
      selected: entry.id === selectedViewId,
      href: withAllDrives(taskViewHref(driveId, entry.id), allDrives),
    })),
  });
  const glance = <TaskGlance driveId={sidebarDriveId ?? driveId} sidebarDriveId={sidebarDriveId} />;
  // All drives keeps its list of drives even beside an open task: the scope, not the open list, decides the pane.
  if (sidebarDriveId === null) {
    return (
      <>
        {views}
        {glance}
        <ListGroup label="Task lists">
          <DriveList row={(drive) => (
            <DriveBranch
              key={drive.id}
              drive={drive}
              section="tasks"
              object={selectedPageId === null || objectDriveId === null ? null : { driveId: objectDriveId, id: selectedPageId }}
              roomy={roomy}
              body={() => <DriveTaskLists driveId={drive.id} selectedPageId={selectedPageId} />}
            />
          )} />
        </ListGroup>
      </>
    );
  }
  if (holder !== null && selectedPageId !== null) {
    return <TaskSiblings driveId={driveId} holder={holder} pageId={selectedPageId} />;
  }
  if (lists === undefined) {
    return (
      <>
        {views}
        {glance}
        {renderTasksPane(error === undefined ? { state: 'loading' } : { state: 'error', retry })}
      </>
    );
  }
  return (
    <>
      {views}
      {glance}
      {renderTasksPane({
        state: 'ready',
        empty: lists.length === 0,
        rows: lists.map((entry) => (
          <TaskListRow
            key={entry.pageId}
            driveId={sidebarDriveId}
            pageId={entry.pageId}
            title={entry.title}
            selected={entry.pageId === selectedPageId}
          />
        )),
      })}
    </>
  );
}
