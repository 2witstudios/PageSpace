'use client';

import Link from '@/imago/routing/link';
import { useState, type ReactNode } from 'react';
import { useSWRConfig } from 'swr';
import { useApiClient } from '@/imago/api/swr-provider';
import { ApiError } from '@/imago/api/errors';
import { cn } from '../../cn';
import { Icon } from '../../components/icon/icon';
import { Popover } from '../../components/popover/popover';
import { useDriveNames } from '../../frame/drives/use-drive-names';
import { changeTaskRelationship, type TaskRelationship } from '../task-api/task-api';
import { hasTaskLinks } from '../task-meta/task-meta';
import type { Task } from '../task-model/task';
import { taskHref } from '../task-object/task-route';
import { allTasks } from '../task-tree/task-tree';
import { useDriveTaskLists, useTaskList } from '../use-tasks/use-tasks';

const button = 'cursor-pointer rounded-md px-2 py-1 text-xs text-ink-muted hover:bg-surface-overlay hover:text-ink disabled:opacity-50';
const select = 'w-full rounded-md border border-hairline bg-background p-2 text-sm text-ink';

type Props = {
  readonly task: Task;
  readonly driveId: string;
  readonly currentListId: string;
  readonly currentListTitle: string;
  readonly canEditTask: boolean;
  readonly canEditPlacement: boolean;
};

type RelationshipLinksProps = {
  readonly task: Task;
  readonly busy?: boolean;
  readonly removePlacement?: () => void;
  readonly removePrerequisite?: (prerequisiteId: string) => void;
};

function RelationshipLinks({ task, busy, removePlacement, removePrerequisite }: RelationshipLinksProps) {
  return (
    <>
      {task.homeList ? (
        <div className="flex flex-wrap items-center justify-between gap-1">
          <Link href={taskHref(task.homeList.driveId, task.homeList.pageId)} className="text-accent-deep hover:underline">
            Home list · {task.homeList.title}
          </Link>
          {removePlacement ? (
            <button type="button" className={button} disabled={busy} onClick={removePlacement}>
              Remove from this list
            </button>
          ) : null}
        </div>
      ) : null}
      {task.otherPlacements?.length ? (
        <div className="flex flex-col gap-1">
          <p className="text-xs text-ink-muted">Linked lists</p>
          <ul className="flex flex-col gap-1" aria-label="Linked lists">
            {task.otherPlacements.map(({ pageId, driveId, title }) => (
              <li key={pageId}>
                <Link href={taskHref(driveId, pageId)} className="text-accent-deep hover:underline">{title}</Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {task.blockers?.length ? (
        <ul className="flex flex-col gap-1" aria-label="Prerequisites">
          {task.blockers.map((blocker) => (
            <li key={blocker.taskId} className="flex items-center justify-between gap-1">
              <Link href={taskHref(blocker.driveId, blocker.pageId)} className="text-accent-deep hover:underline">
                {blocker.title}{blocker.complete ? ' (complete)' : ''}
              </Link>
              {removePrerequisite ? (
                <button type="button" className={button} disabled={busy} aria-label={`Remove prerequisite ${blocker.title}`} onClick={() => removePrerequisite(blocker.taskId)}>
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function RelationshipEditor({ task, driveId, currentListId, currentListTitle, canEditTask, canEditPlacement }: Props) {
  const client = useApiClient();
  const { mutate } = useSWRConfig();
  const drives = useDriveNames(canEditTask);
  const homeDriveId = task.homeList?.driveId ?? task.sourceDriveId ?? driveId;
  const homeList = { pageId: task.homeList?.pageId ?? currentListId, title: task.homeList?.title ?? currentListTitle };
  const [selectedDrive, setSelectedDrive] = useState(homeDriveId);
  const [listPageId, setListPageId] = useState(homeList.pageId);
  const [prerequisiteId, setPrerequisiteId] = useState('');
  const [mode, setMode] = useState<TaskRelationship['kind']>('dependency');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const { lists, error: listError } = useDriveTaskLists(canEditTask ? selectedDrive : null);
  const available = lists ?? [];
  const candidates = mode === 'dependency'
    ? selectedDrive === homeDriveId && !available.some((list) => list.pageId === homeList.pageId)
      ? [homeList, ...available]
      : available
    : available.filter(({ pageId }) => pageId !== currentListId && pageId !== homeList.pageId
      && !task.otherPlacements?.some((placement) => placement.pageId === pageId));
  const chosen = candidates.find((list) => list.pageId === listPageId);
  const { list, error: taskError } = useTaskList(canEditTask && mode === 'dependency' ? chosen?.pageId ?? null : null, chosen?.title ?? '');
  const prerequisites = list === undefined ? [] : allTasks(list).filter((candidate) =>
    candidate.id !== task.id && !task.blockers?.some((blocker) => blocker.taskId === candidate.id),
  );

  const save = async (relationship: TaskRelationship, remove = false) => {
    setBusy(true);
    setMessage('');
    try {
      const result = await changeTaskRelationship(client, task.id, relationship, remove);
      await mutate((key) => Array.isArray(key) && key[0] === 'imago:task-tree');
      setMessage(remove ? 'Removed.' : result.alreadyLinked ? 'Already linked.' : 'Added.');
      if (relationship.kind === 'placement' && !remove) setListPageId('');
      setPrerequisiteId('');
    } catch (error) {
      setMessage(error instanceof ApiError ? error.message : 'Could not save the task relationship.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2 p-2 text-sm">
      <RelationshipLinks
        task={task}
        busy={busy}
        removePlacement={canEditPlacement ? () => void save({ kind: 'placement', listPageId: currentListId }, true) : undefined}
        removePrerequisite={canEditTask ? (prerequisiteId) => void save({ kind: 'dependency', prerequisiteId }, true) : undefined}
      />
      {canEditTask ? (
        <form className="flex flex-col gap-2" onSubmit={(event) => {
          event.preventDefault();
          if (chosen === undefined) return;
          if (mode === 'placement') void save({ kind: 'placement', listPageId: chosen.pageId });
          else if (prerequisites.some((candidate) => candidate.id === prerequisiteId)) void save({ kind: 'dependency', prerequisiteId });
        }}>
          <select aria-label="Relationship" className={select} value={mode} disabled={busy} onChange={(event) => {
            const next = event.currentTarget.value === 'placement' ? 'placement' : 'dependency';
            setMode(next);
            setListPageId(next === 'dependency' && selectedDrive === homeDriveId ? homeList.pageId : '');
            setPrerequisiteId('');
            setMessage('');
          }}>
            <option value="placement">Add to another list</option>
            <option value="dependency">Blocked by</option>
          </select>
          {drives && drives.size > 1 ? (
            <select aria-label="Drive" className={select} value={selectedDrive} disabled={busy} onChange={(event) => {
              setSelectedDrive(event.currentTarget.value);
              setListPageId('');
              setPrerequisiteId('');
              setMessage('');
            }}>
              {[...drives].map(([id, title]) => <option key={id} value={id}>{title}</option>)}
            </select>
          ) : null}
          <select aria-label="Task list" className={select} value={chosen?.pageId ?? ''} disabled={busy} onChange={(event) => {
            setListPageId(event.currentTarget.value);
            setPrerequisiteId('');
            setMessage('');
          }}>
            <option value="">{listError ? 'Could not load lists' : lists === undefined ? 'Loading lists…' : 'Choose a task list'}</option>
            {candidates.map((entry) => <option key={entry.pageId} value={entry.pageId}>{entry.title}</option>)}
          </select>
          {mode === 'dependency' && chosen !== undefined ? (
            <select aria-label="Prerequisite" className={select} value={prerequisiteId} disabled={busy} onChange={(event) => {
              setPrerequisiteId(event.currentTarget.value);
              setMessage('');
            }}>
              <option value="">{taskError ? 'Could not load tasks' : list === undefined ? 'Loading tasks…' : 'Choose a task'}</option>
              {prerequisites.map((entry) => <option key={entry.id} value={entry.id}>{entry.title}</option>)}
            </select>
          ) : null}
          <button type="submit" className={`${button} self-end`} disabled={busy || chosen === undefined || (mode === 'dependency' && prerequisiteId === '')}>
            {mode === 'placement' ? 'Add to list' : 'Add prerequisite'}
          </button>
        </form>
      ) : null}
      {message === '' ? null : <p role="status" className="text-xs text-ink-muted">{message}</p>}
    </div>
  );
}

function RelationshipPopover({ task, children }: { readonly task: Task; readonly children: ReactNode }) {
  const linked = hasTaskLinks(task);
  const label = `Link task: ${task.title}`;
  const triggerLabel = linked ? `Linked task: ${task.title}` : label;
  return (
    <Popover label={label} align="end" trigger={
      <button
        type="button"
        className={cn(
          'relative inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md hover:bg-surface-overlay hover:text-ink',
          linked ? 'text-accent-deep' : 'text-ink-muted',
        )}
        aria-label={triggerLabel}
        title={triggerLabel}
      >
        <Icon name="link" size={15} />
        {linked ? <span data-linked="" aria-hidden="true" className="absolute top-1 right-1 size-2 rounded-full bg-current ring-1 ring-background" /> : null}
      </button>
    }>
      {() => children}
    </Popover>
  );
}

export function ReadOnlyTaskRelationships({ task }: { readonly task: Task }) {
  if (!hasTaskLinks(task)) return null;
  return (
    <RelationshipPopover task={task}>
      <div className="flex flex-col gap-2 p-2 text-sm">
        <RelationshipLinks task={task} />
      </div>
    </RelationshipPopover>
  );
}

export function TaskRelationships(props: Props) {
  const { task, canEditTask, canEditPlacement } = props;
  if (!canEditTask && !canEditPlacement) return <ReadOnlyTaskRelationships task={task} />;
  if (!canEditTask && !hasTaskLinks(task)) return null;
  return (
    <RelationshipPopover task={task}>
      <RelationshipEditor {...props} />
    </RelationshipPopover>
  );
}
