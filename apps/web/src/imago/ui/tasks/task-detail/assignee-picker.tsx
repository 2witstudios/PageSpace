'use client';

import { useState, type ReactNode } from 'react';
import { Avatar } from '../../components/avatar/avatar';
import { AvatarGroup } from '../../components/avatar-group/avatar-group';
import { Icon } from '../../components/icon/icon';
import { Popover } from '../../components/popover/popover';
import { menuCheckClass, menuItemClass, menuLabelClass } from '../../components/popover/popover-class';
import type { Assignee } from '../task-model/task';
import { assigneeFace, assigneeLabel } from '../task-model/assignee-label';
import { AgentMark } from '../../components/agent-mark/agent-mark';
import { useAssignable } from '../use-tasks/use-tasks';
import {
  taskAssigneeEmptyClass,
  taskAssigneeFilterClass,
  taskAssigneeListClass,
  taskChipClass,
  taskUnassignedClass,
} from './task-detail-class';

export const sameAssignee = (a: Assignee, b: Assignee): boolean => a.type === b.type && a.id === b.id;

/** Who matches a filter: everyone for a blank one, else by name, ignoring case. */
export const matching = (people: readonly Assignee[], filter: string): readonly Assignee[] => {
  const needle = filter.trim().toLowerCase();
  return needle === '' ? people : people.filter((entry) => entry.name.toLowerCase().includes(needle));
};

type AssigneeOptionsProps = {
  /** Who is on the task now. */
  readonly assigned: readonly Assignee[];
  /** Everyone who may be: the assignable, plus anyone on the task who no longer is. */
  readonly offered: readonly Assignee[];
  /** Void action: puts someone on the task, or takes them off. */
  readonly toggle: (assignee: Assignee) => void;
};

export type AssigneePickerProps = Omit<AssigneeOptionsProps, 'offered'> &
  (
    | { readonly offered: readonly Assignee[] }
    /** Offer the drive's assignable people and agents, asked for only once the picker opens. */
    | { readonly driveId: string }
  ) & {
    readonly triggerClass?: string;
    /** The trigger's content; the faces on the task (or Unassigned) and a chevron by default. */
    readonly triggerContent?: ReactNode;
    /** The trigger's accessible name, when its content does not give one. */
    readonly triggerLabel?: string;
    /** Marks the trigger as a row's field (data-field), so a menu can open it. */
    readonly field?: string;
  };

/** Everyone on offer: the assignable, then anyone on the task who no longer is. */
export const offeredWith = (assignable: readonly Assignee[] | undefined, assigned: readonly Assignee[]): readonly Assignee[] => [
  ...(assignable ?? []),
  ...assigned.filter((person) => !assignable?.some((other) => sameAssignee(person, other))),
];

/** The options for a drive's task: its assignable people and agents, read when the picker opens. */
function DriveAssigneeOptions({ driveId, assigned, toggle }: Omit<AssigneeOptionsProps, 'offered'> & { readonly driveId: string }): ReactNode {
  const { assignable } = useAssignable(driveId);
  return <AssigneeOptions assigned={assigned} offered={offeredWith(assignable, assigned)} toggle={toggle} />;
}

function AssigneeOptions({ assigned, offered, toggle }: AssigneeOptionsProps): ReactNode {
  const [filter, setFilter] = useState('');
  const shown = matching(offered, filter);
  return (
    <>
      <input
        type="search"
        aria-label="Filter people and agents"
        placeholder="Filter…"
        value={filter}
        className={taskAssigneeFilterClass}
        onChange={(event) => setFilter(event.currentTarget.value)}
      />
      <div className={taskAssigneeListClass}>
        {shown.length === 0 ? <p className={taskAssigneeEmptyClass}>No one matches</p> : null}
        {(['user', 'agent'] as const).map((type) => {
          const group = shown.filter((entry) => entry.type === type);
          const name = type === 'user' ? 'Members' : 'Agents';
          return group.length === 0 ? null : (
            <div key={type} role="group" aria-label={name} className="flex flex-col">
              <p className={menuLabelClass}>{name}</p>
              {group.map((entry) => {
                const on = assigned.some((other) => sameAssignee(entry, other));
                return (
                  <button
                    key={`${entry.type}:${entry.id}`}
                    type="button"
                    role="checkbox"
                    aria-checked={on}
                    aria-label={`Assign ${assigneeLabel(entry)}`}
                    className={menuItemClass}
                    onClick={() => toggle(entry)}
                  >
                    <span aria-hidden="true" className="flex">
                      <Avatar name={entry.name} src={entry.image} size="xs" agentId={entry.type === 'agent' ? entry.id : undefined} />
                    </span>
                    <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                    {entry.type === 'user' ? <AgentMark accountType={entry.accountType} /> : null}
                    {on ? <Icon name="check" size={14} className={menuCheckClass} /> : null}
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
    </>
  );
}

/** The faces on the task as a chip; it opens the people and agents to tick, filtered as typed. */
export function AssigneePicker(props: AssigneePickerProps): ReactNode {
  const { assigned, toggle } = props;
  return (
    <Popover
      label="Assignees"
      trigger={
        <button type="button" className={props.triggerClass ?? taskChipClass} aria-label={props.triggerLabel} data-field={props.field}>
          {props.triggerContent ?? (
            <>
              {assigned.length === 0 ? (
                <span className={taskUnassignedClass}>Unassigned</span>
              ) : (
                <AvatarGroup faces={assigned.map(assigneeFace)} label="Assigned to" />
              )}
              <Icon name="chevronDown" size={12} />
            </>
          )}
        </button>
      }
    >
      {() =>
        'driveId' in props ? (
          <DriveAssigneeOptions driveId={props.driveId} assigned={assigned} toggle={toggle} />
        ) : (
          <AssigneeOptions assigned={assigned} offered={props.offered} toggle={toggle} />
        )
      }
    </Popover>
  );
}
