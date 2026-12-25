import { DEFAULT_STATUS_CONFIG, type TaskStatusGroup } from '@/lib/task-status-config';
import { withAgentMarker } from '@pagespace/lib/auth/agent/display-name';
import type { Task } from './types';

export interface StatusDisplay {
  label: string;
  color: string;
  group: TaskStatusGroup;
}

/**
 * Resolve status display for a task. Prefers server-enriched metadata
 * (statusLabel/statusColor/statusGroup) when all three are present,
 * then falls back to DEFAULT_STATUS_CONFIG, then to a safe default.
 */
export function getStatusDisplay(task: Task): StatusDisplay {
  if (task.statusLabel && task.statusColor && task.statusGroup) {
    return { label: task.statusLabel, color: task.statusColor, group: task.statusGroup };
  }
  const defaultConfig = DEFAULT_STATUS_CONFIG[task.status];
  if (defaultConfig) return defaultConfig;
  return { label: task.status, color: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400', group: 'todo' };
}

/** A user assignee's name, plain-text-marked when it belongs to an AI agent account (Agent Signup 2c). */
function userAssigneeName(user: { name: string | null; accountType?: string | null } | null | undefined): string | null {
  return user?.name ? withAgentMarker(user.name, user.accountType) : null;
}

export function getAssigneeText(task: Task): string | null {
  if (task.assignees && task.assignees.length > 0) {
    return task.assignees.map(a => userAssigneeName(a.user) || a.agentPage?.title).filter(Boolean).join(', ') || null;
  }
  return userAssigneeName(task.assignee) || task.assigneeAgent?.title || null;
}
