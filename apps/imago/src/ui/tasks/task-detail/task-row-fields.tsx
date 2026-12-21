'use client';

import { useState, type ReactNode } from 'react';
import { DatePicker } from '../../components/date-picker/date-picker';
import { Icon } from '../../components/icon/icon';
import { cn } from '../../cn';
import { ChoiceMenu } from '../../components/popover/menu';
import { Popover } from '../../components/popover/popover';
import { TaskDescription } from '../task-description/task-description';
import { dueLabel, isPriority, priorities } from '../task-meta/task-meta';
import type { Task, TaskList } from '../task-model/task';
import { defaultStatuses } from '../task-model/from-api';
import { statusesForTask } from '../task-tree/task-tree';
import { useAssignable, type ActionResult, type TaskActions } from '../use-tasks/use-tasks';
import { AssigneePicker, sameAssignee } from './assignee-picker';
import { dueDateFor, dueDay } from './due-date';
import { TaskRelationships } from './task-relationships';

export type RenderTaskFields = (task: Task, list: TaskList) => ReactNode;

/** A field a row's controls set, as its trigger's data-field names it. */
export type TaskField = 'priority' | 'assignees' | 'due';

/**
 * Opens one of a row's field controls inside `scope` (a card's ⋯ menu offers them, IMX-6.13),
 * with focus on its trigger. The priority menu (Radix's menu) opens on Down; the people and
 * due-date popovers open on a click; each ignores the other's way in.
 */
export const openTaskField = (scope: Element | null | undefined, field: TaskField): void => {
  const trigger = scope?.querySelector<HTMLElement>(`[data-field="${field}"]`);
  if (trigger === null || trigger === undefined) return;
  trigger.focus();
  trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  trigger.click();
};

const chip = 'cursor-pointer rounded-md px-1 py-1 text-xs text-ink-muted hover:bg-surface-overlay hover:text-ink focus-visible:text-ink';
const field = 'w-full rounded-md border border-hairline bg-background px-2 py-1 text-sm text-ink';
const quiet = 'opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 aria-expanded:opacity-100 touch:opacity-100';

function TaskRowDetails({ task, actions, report }: { readonly task: Task; readonly actions: TaskActions; readonly report: (result: ActionResult) => void }) {
  const [title, setTitle] = useState(task.title);

  return (
    <div className="flex flex-col gap-3 p-2">
      <form
        className="flex flex-col gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          const next = title.trim();
          if (next !== '' && next !== task.title) void actions.update(task.id, { title: next }).then(report);
        }}
      >
        <label className="flex flex-col gap-1 text-xs text-ink-muted">
          Title
          <input className={field} value={title} onChange={(event) => setTitle(event.currentTarget.value)} />
        </label>
        <button type="submit" className={`${chip} self-end`} disabled={title.trim() === '' || title.trim() === task.title}>
          Save title
        </button>
      </form>
      <div className="flex flex-col gap-1 text-xs text-ink-muted">
        <span>Description</span>
        <TaskDescription pageId={task.pageId} />
      </div>
    </div>
  );
}

type TaskRowFieldsProps = {
  readonly task: Task;
  readonly list: TaskList;
  readonly driveId: string;
  readonly today: string;
  readonly currentListId: string;
  readonly canEditPlacement: boolean;
  readonly actions: TaskActions;
};

export function TaskRowFields({ task, list, driveId, currentListId, canEditPlacement, today, actions }: TaskRowFieldsProps) {
  const canEditTask = task.homeList?.canEdit !== false;
  const relationships = <TaskRelationships task={task} driveId={driveId} currentListId={currentListId} currentListTitle={list.title} canEditTask={canEditTask} canEditPlacement={canEditPlacement} />;
  if (!canEditTask) {
    const status = statusesForTask(list, task).find((entry) => entry.slug === task.status)?.name ?? task.status;
    return <div className="flex flex-wrap items-center gap-1 text-xs text-ink-muted">{status}{relationships}</div>;
  }
  return <EditableFields task={task} list={list} driveId={task.homeList?.driveId ?? task.sourceDriveId ?? driveId} today={today} actions={actions} relationships={relationships} />;
}

function EditableFields({ task, list, driveId, today, actions, relationships }: Omit<TaskRowFieldsProps, 'currentListId' | 'canEditPlacement'> & { readonly relationships: ReactNode }) {
  const [refusal, setRefusal] = useState<string | null>(null);
  const { assignable } = useAssignable(driveId);
  const offered = [...(assignable ?? []), ...task.assignees.filter((person) => !assignable?.some((other) => sameAssignee(person, other)))];
  const configuredStatuses = statusesForTask(list, task);
  const statuses = configuredStatuses.length === 0 ? defaultStatuses : configuredStatuses;
  const configuredStatus = statuses.find((entry) => entry.slug === task.status);
  const status = configuredStatus?.name ?? task.status;
  const priority = priorities.find((entry) => entry.value === task.priority)?.label ?? 'Medium';
  const report = (result: ActionResult) => setRefusal(result.ok ? null : result.refusal);

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1" role="group" aria-label={`Edit ${task.title}`}>
      <ChoiceMenu
        label="Status"
        value={task.status}
        options={statuses.map((entry) => ({ value: entry.slug, label: entry.name }))}
        choose={(slug) => { void actions.setStatus(task.id, slug).then(report); }}
        trigger={<button type="button" className={cn(chip, task.homeList === undefined && configuredStatus?.slug === 'pending' && quiet)} aria-label={`Status: ${status}`} title={task.homeList ? `Status from ${task.homeList.title}` : undefined}>{status}</button>}
      />
      <AssigneePicker
        assigned={task.assignees}
        offered={offered}
        toggle={(person) => { void actions.toggleAssignee(task.id, person).then(report); }}
        triggerClass={cn(chip, 'inline-flex items-center gap-1', task.assignees.length === 0 && quiet)}
        field="assignees"
      />
      <ChoiceMenu
        label="Priority"
        value={task.priority}
        options={priorities}
        choose={(value) => {
          if (isPriority(value)) void actions.update(task.id, { priority: value }).then(report);
        }}
        trigger={<button type="button" data-field="priority" className={cn(chip, task.priority === 'medium' && quiet)} aria-label={`Priority: ${priority}`}><Icon name="flag" size={13} /></button>}
      />
      <Popover label="Due date" trigger={
        <button type="button" data-field="due" className={cn(chip, 'inline-flex items-center gap-1', task.dueDate === null && quiet)} aria-label={task.dueDate === null ? 'Set due date' : `Due date: ${dueLabel(task.dueDate, today)}`}>
          <Icon name="calendar" size={13} />
          {task.dueDate === null ? null : dueLabel(task.dueDate, today)}
        </button>
      }>
        {(close) => (
          <DatePicker label="Due date" value={dueDay(task.dueDate)} today={today} min={dueDay(task.startDate)} done={close} pick={(day) => {
            close();
            void actions.update(task.id, { dueDate: day === null ? null : dueDateFor(day) }).then(report);
          }} />
        )}
      </Popover>
      <Popover
        label={`Details for ${task.title}`}
        trigger={<button type="button" className={cn(chip, !task.hasContent && quiet)} aria-label="Edit title and description" title="Edit title and description"><Icon name="page" size={13} /></button>}
      >
        {() => <TaskRowDetails task={task} actions={actions} report={report} />}
      </Popover>
      {relationships}
      {refusal === null ? null : <p role="status" className="basis-full text-xs text-status-danger">{refusal}</p>}
    </div>
  );
}
