'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useSWRConfig } from 'swr';
import { useApiClient } from '@/api/swr-provider';
import { ApiError } from '@/api/errors';
import { Popover } from '../../components/popover/popover';
import { useDriveNames } from '../../frame/drives/use-drive-names';
import { changeTaskRelationship, type TaskRelationship } from '../task-api/task-api';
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
  readonly canEditTask: boolean;
  readonly canEditPlacement: boolean;
};

function RelationshipEditor({ task, driveId, currentListId, canEditTask, canEditPlacement }: Props) {
  const client = useApiClient();
  const { mutate } = useSWRConfig();
  const drives = useDriveNames(true);
  const [selectedDrive, setSelectedDrive] = useState(driveId);
  const [listPageId, setListPageId] = useState('');
  const [prerequisiteId, setPrerequisiteId] = useState('');
  const [mode, setMode] = useState<TaskRelationship['kind']>('placement');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const { lists, error: listError } = useDriveTaskLists(canEditTask ? selectedDrive : null);
  const candidates = lists?.filter((list) => mode === 'dependency' || (list.pageId !== currentListId && list.pageId !== task.homeList?.pageId));
  const chosen = candidates?.find((list) => list.pageId === listPageId);
  const { list, error: taskError } = useTaskList(mode === 'dependency' ? chosen?.pageId ?? null : null, chosen?.title ?? '');
  const prerequisites = list === undefined ? [] : allTasks(list).filter((candidate) =>
    candidate.id !== task.id && !task.blockers?.some((blocker) => blocker.taskId === candidate.id),
  );

  const save = async (relationship: TaskRelationship, remove = false) => {
    setBusy(true);
    setMessage('');
    try {
      await changeTaskRelationship(client, task.id, relationship, remove);
      await mutate((key) => Array.isArray(key) && key[0] === 'imago:task-tree');
      setMessage(remove ? 'Removed.' : 'Added.');
      setPrerequisiteId('');
    } catch (error) {
      setMessage(error instanceof ApiError ? error.message : 'Could not save the task relationship.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2 p-2 text-sm">
      {task.homeList ? (
        <div className="flex flex-wrap items-center justify-between gap-1">
          <Link href={taskHref(task.homeList.driveId, task.homeList.pageId)} className="text-accent-deep hover:underline">
            Home list · {task.homeList.title}
          </Link>
          {canEditPlacement ? (
            <button type="button" className={button} disabled={busy} onClick={() => void save({ kind: 'placement', listPageId: currentListId }, true)}>
              Remove from this list
            </button>
          ) : null}
        </div>
      ) : null}
      {task.blockers?.length ? (
        <ul className="flex flex-col gap-1" aria-label="Prerequisites">
          {task.blockers.map((blocker) => (
            <li key={blocker.taskId} className="flex items-center justify-between gap-1">
              <Link href={taskHref(blocker.driveId, blocker.pageId)} className="text-accent-deep hover:underline">
                {blocker.title}{blocker.complete ? ' (complete)' : ''}
              </Link>
              {canEditTask ? (
                <button type="button" className={button} disabled={busy} aria-label={`Remove prerequisite ${blocker.title}`} onClick={() => void save({ kind: 'dependency', prerequisiteId: blocker.taskId }, true)}>
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {canEditTask ? (
        <form className="flex flex-col gap-2" onSubmit={(event) => {
          event.preventDefault();
          if (chosen === undefined) return;
          if (mode === 'placement') void save({ kind: 'placement', listPageId: chosen.pageId });
          else if (prerequisites.some((candidate) => candidate.id === prerequisiteId)) void save({ kind: 'dependency', prerequisiteId });
        }}>
          <select aria-label="Relationship" className={select} value={mode} disabled={busy} onChange={(event) => {
            setMode(event.currentTarget.value === 'dependency' ? 'dependency' : 'placement');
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
            <option value="">{listError ? 'Could not load lists' : candidates === undefined ? 'Loading lists…' : 'Choose a task list'}</option>
            {candidates?.map((entry) => <option key={entry.pageId} value={entry.pageId}>{entry.title}</option>)}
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

export function TaskRelationships(props: Props) {
  return (
    <Popover label={`Task links for ${props.task.title}`} trigger={<button type="button" className={button}>Task links</button>}>
      {() => <RelationshipEditor {...props} />}
    </Popover>
  );
}
