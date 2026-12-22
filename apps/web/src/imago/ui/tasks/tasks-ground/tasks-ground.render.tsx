import { taskHref } from '../task-object/task-route';
import Link from '@/imago/routing/link';
import type { ReactNode } from 'react';
import { Checkbox } from '../../components/checkbox/checkbox';
import { renderErrorState } from '../../frame/edge-state/edge-state.render';
import type { StatusGroupFilter } from '../task-model/task';
import type { GroundRow, GroundSection } from './ground-rows';
import { GroundRowFields, renderPeople, renderPriorityBars, type GroundRowEdits } from './ground-row-fields';
import {
  dueClass,
  groundClass,
  groundHeadingClass,
  groundInnerClass,
  groundNoticeClass,
  groundSubtitleClass,
  priorityClass,
  peopleClass,
  rowClass,
  rowMetaClass,
  rowNoticeClass,
  rowTitleClass,
  rowWrapClass,
  sectionClass,
  sectionCountClass,
  sectionHeadClass,
  statusDotClass,
  statusGroupClass,
  statusOptionClass,
  statusPillClass,
} from './tasks-ground-class';

const STATUS_OPTIONS: readonly { readonly value: StatusGroupFilter; readonly label: string }[] = [
  { value: 'active', label: 'Active' },
  { value: 'completed', label: 'Completed' },
  { value: 'all', label: 'All' },
];

/** What the ground says when its rows are none: the status's own word for it. */
export const emptyLabelFor = (status: StatusGroupFilter): string =>
  status === 'completed' ? 'No completed tasks in this view.' : status === 'active' ? 'No open tasks in this view.' : 'No tasks in this view.';

export type TasksGroundRenderProps = {
  readonly taskLink?: (row: GroundRow) => string;
  readonly heading: string;
  /** undefined while the count of lists is unknown. */
  readonly subtitle: string | undefined;
  readonly status: StatusGroupFilter;
  readonly onStatus: (status: StatusGroupFilter) => void;
  /** Void action: ticks a row done, or opens it again. */
  readonly toggleComplete: (taskId: string) => void;
  /** Why the last tick or edit was refused, under the row it was made on. */
  readonly notice: { readonly at: string; readonly message: string } | null;
  /** Sets a row's priority, people and due date in place (IMX-6.13); without it they only show. */
  readonly edits?: GroundRowEdits;
  readonly state:
    | { readonly kind: 'loading' }
    | { readonly kind: 'error'; readonly retry: () => void }
    | { readonly kind: 'ready'; readonly sections: readonly GroundSection[] };
};

type RowContext = Pick<TasksGroundRenderProps, 'toggleComplete' | 'notice' | 'taskLink' | 'edits'>;

/** One row: its checkbox, the title and list, its status, priority, people and due date; a refusal under it. */
function renderRow(row: GroundRow, { toggleComplete, notice, taskLink, edits }: RowContext): ReactNode {
  const href = taskLink?.(row) ?? taskHref(row.driveId, row.pageId);
  return (
    <div key={row.id} className={rowWrapClass}>
      <div role="row" className={rowClass(row.done)}>
        <Checkbox checked={row.done} label={`Complete ${row.title}`} toggle={() => toggleComplete(row.id)} />
        <span className="flex min-w-0 flex-1 flex-col">
          <Link href={href} prefetch className={rowTitleClass(row.done)}>
            {row.title}
          </Link>
          <span className={rowMetaClass}>{row.drive === null ? row.list : `${row.list} · ${row.drive}`}</span>
        </span>
        <span className={statusPillClass}>
          <span aria-hidden="true" className={statusDotClass(row.statusGroup)} />
          {row.statusLabel}
        </span>
        {edits === undefined ? (
          <>
            <span role="img" aria-label={`Priority ${row.priority}`} className={priorityClass}>
              {renderPriorityBars(row.priority)}
            </span>
            <span className={peopleClass}>{renderPeople(row.people)}</span>
            <span className={dueClass(row.dueTone)}>{row.due}</span>
          </>
        ) : (
          <GroundRowFields row={row} edits={edits} />
        )}
      </div>
      {notice?.at === row.id ? (
        <p role="status" className={rowNoticeClass}>
          {notice.message}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The Tasks index: the viewer's tasks in one status group, grouped by due
 * date. It fills the middle column, with Imago docked beside it.
 */
export function renderTasksGround({
  heading,
  taskLink,
  subtitle,
  status,
  onStatus,
  toggleComplete,
  notice,
  edits,
  state,
}: TasksGroundRenderProps): ReactNode {
  const rows = state.kind === 'ready' ? state.sections.reduce((count, section) => count + section.rows.length, 0) : null;
  return (
    <section aria-label={heading} className={groundClass}>
      <div className={groundInnerClass}>
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h2 className={groundHeadingClass}>{heading}</h2>
            {subtitle === undefined ? null : <p className={groundSubtitleClass}>{subtitle}</p>}
          </div>
          <div role="group" aria-label="Status" className={statusGroupClass}>
            {STATUS_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={option.value === status}
                className={statusOptionClass(option.value === status)}
                onClick={() => onStatus(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
        {state.kind === 'loading' ? (
          <p role="status" className={groundNoticeClass}>
            Loading tasks…
          </p>
        ) : state.kind === 'error' ? (
          renderErrorState({ title: 'Could not load tasks', retry: state.retry })
        ) : rows === 0 ? (
          <p className={groundNoticeClass}>{emptyLabelFor(status)}</p>
        ) : (
          state.sections
            .filter((section) => section.rows.length > 0)
            .map((section) => (
              <section key={section.name} className={sectionClass} aria-label={section.name}>
                <h3 className={sectionHeadClass}>
                  {section.name}
                  <span className={sectionCountClass}>{section.rows.length}</span>
                </h3>
                {section.rows.map((row) => renderRow(row, { toggleComplete, notice, taskLink, edits }))}
              </section>
            ))
        )}
      </div>
    </section>
  );
}
