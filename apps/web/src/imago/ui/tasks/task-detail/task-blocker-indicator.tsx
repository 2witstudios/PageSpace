import Link from '@/imago/routing/link';
import { Popover } from '../../components/popover/popover';
import { isBlocked } from '../task-meta/task-meta';
import type { Task } from '../task-model/task';
import { taskHref } from '../task-object/task-route';

export function TaskBlockerIndicator({ task, className = 'text-xs text-live' }: { readonly task: Task; readonly className?: string }) {
  const waiting = task.blockers?.filter((blocker) => !blocker.complete) ?? [];
  if (waiting.length === 0) return isBlocked(task) ? <span data-blocked="" className={className}>Blocked</span> : null;
  return (
    <Popover
      label={`Blocked by · ${task.title}`}
      trigger={<button type="button" data-blocked="" className={`${className} cursor-pointer rounded-md px-1 hover:bg-live-soft`}>Blocked</button>}
    >
      {() => (
        <ul aria-label="Unfinished prerequisites" className="flex flex-col gap-1 p-2 text-sm">
          {waiting.map((blocker) => (
            <li key={blocker.taskId}>
              <Link href={taskHref(blocker.driveId, blocker.pageId)} className="text-accent-deep hover:underline">{blocker.title}</Link>
            </li>
          ))}
        </ul>
      )}
    </Popover>
  );
}
