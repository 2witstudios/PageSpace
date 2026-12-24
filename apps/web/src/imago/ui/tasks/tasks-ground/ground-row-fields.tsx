'use client';

// A ground or Needs attention row's priority, people and due date, each a
// control that sets it in place (IMX-6.13), as classic's task rows do. An
// unset field stays quiet until its row is reached for, and shows on touch.

import type { ReactNode } from 'react';
import { cn } from '../../cn';
import { AvatarPhoto } from '../../components/avatar/avatar-photo';
import { DatePicker } from '../../components/date-picker/date-picker';
import { Icon } from '../../components/icon/icon';
import { ChoiceMenu } from '../../components/popover/menu';
import { Popover } from '../../components/popover/popover';
import { AssigneePicker } from '../task-detail/assignee-picker';
import { dueDateFor, dueDay } from '../task-detail/due-date';
import { isPriority, priorities } from '../task-meta/task-meta';
import { assigneeLabel } from '../task-model/assignee-label';
import type { Assignee, Priority } from '../task-model/task';
import type { GroundRow } from './ground-rows';
import {
  avatarClass,
  avatarOverlapClass,
  dueClass,
  fieldButtonClass,
  fieldIconClass,
  glanceDueClass,
  peopleClass,
  priorityBarClass,
  priorityClass,
} from './tasks-ground-class';
import { quietFieldClass } from '../task-row/task-row-class';

export type GroundRowEdits = {
  /** The viewer's own day, YYYY-MM-DD: what the date picker opens on. */
  readonly today: string;
  /** Void action: sets a row's priority. */
  readonly setPriority: (row: GroundRow, priority: Priority) => void;
  /** Void action: sets a row's due date (an instant), or clears it with null. */
  readonly setDue: (row: GroundRow, dueDate: string | null) => void;
  /** Void action: puts a person or agent on a row's task, or takes them off. */
  readonly toggleAssignee: (row: GroundRow, person: Assignee) => void;
};

/** The three priority bars, shortest first: their heights as the theme's h-1, h-2 and h-3. */
const PRIORITY_BARS = [4, 8, 12] as const;

const initials = (name: string): string => {
  const letters = name.trim().split(/\s+/).map((part) => part.charAt(0)).join('').slice(0, 2).toUpperCase();
  return letters === '' ? '?' : letters;
};

const priorityLabel = (priority: Priority): string => priorities.find((entry) => entry.value === priority)?.label ?? 'Medium';

/** A row's priority as three bars, lit to its level. */
export const renderPriorityBars = (priority: Priority): ReactNode => {
  const level = priority === 'high' ? 3 : priority === 'medium' ? 2 : 1;
  return PRIORITY_BARS.map((height, index) => (
    <span key={height} aria-hidden="true" className={priorityBarClass(index < level, height, priority)} />
  ));
};

/** A row's people as overlapping faces, each titled with its name. */
export const renderPeople = (people: readonly Assignee[]): ReactNode =>
  people.map((person, index) => (
    <span
      key={`${person.type}-${person.id}`}
      title={assigneeLabel(person)}
      className={`${avatarClass(person.type === 'agent')} ${index > 0 ? avatarOverlapClass : ''}`}
    >
      <AvatarPhoto key={person.image} src={person.image}>{initials(person.name)}</AvatarPhoto>
    </span>
  ));

/**
 * The row's three settable fields. `compact` (the Needs attention glance) draws priority as a
 * flag shown only when raised or lowered, and leaves the people and due date unfixed in width.
 */
export function GroundRowFields({ row, edits, compact = false }: { readonly row: GroundRow; readonly edits: GroundRowEdits; readonly compact?: boolean }): ReactNode {
  const priority = priorityLabel(row.priority);
  const unassigned = row.people.length === 0;
  const undated = row.dueDate === null;
  return (
    <>
      <ChoiceMenu
        label={`Priority for ${row.title}`}
        value={row.priority}
        options={priorities}
        align="end"
        choose={(value) => {
          if (isPriority(value)) edits.setPriority(row, value);
        }}
        trigger={
          <button
            type="button"
            aria-label={`Priority: ${priority}`}
            title={`Priority: ${priority}`}
            className={cn(fieldButtonClass, compact && row.priority === 'medium' && quietFieldClass)}
          >
            {compact ? (
              <Icon name="flag" size={13} className={row.priority === 'high' ? 'text-status-warning' : fieldIconClass} />
            ) : (
              <span className={priorityClass}>{renderPriorityBars(row.priority)}</span>
            )}
          </button>
        }
      />
      <AssigneePicker
        driveId={row.driveId}
        assigned={row.people}
        toggle={(person) => edits.toggleAssignee(row, person)}
        triggerLabel={unassigned ? `Assign ${row.title}` : `Assigned to ${row.people.map(assigneeLabel).join(', ')}`}
        triggerClass={cn(fieldButtonClass, !compact && peopleClass, unassigned && quietFieldClass)}
        triggerContent={unassigned ? <Icon name="members" size={14} className={fieldIconClass} /> : renderPeople(row.people)}
      />
      <Popover
        label={`Due date for ${row.title}`}
        align="end"
        trigger={
          <button
            type="button"
            aria-label={undated ? 'Set due date' : `Due date: ${row.due}`}
            className={cn(fieldButtonClass, compact ? glanceDueClass(row.dueTone) : dueClass(row.dueTone), undated && quietFieldClass)}
          >
            {undated ? <Icon name="calendar" size={13} className={fieldIconClass} /> : row.due}
          </button>
        }
      >
        {(close) => (
          <DatePicker
            label="Due date"
            value={dueDay(row.dueDate)}
            today={edits.today}
            min={dueDay(row.startDate) || undefined}
            done={close}
            pick={(day) => {
              close();
              edits.setDue(row, day === null ? null : dueDateFor(day));
            }}
          />
        )}
      </Popover>
    </>
  );
}
