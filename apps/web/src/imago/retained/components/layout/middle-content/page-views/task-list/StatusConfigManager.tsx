'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { post, put, del } from '@/imago/retained/lib/auth/auth-fetch';
import { Button } from '@/imago/retained/components/ui/button';
import { Input } from '@/imago/retained/components/ui/input';
import { Badge } from '@/imago/retained/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/imago/retained/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/imago/retained/components/ui/alert-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/imago/retained/components/ui/select';
import { Label } from '@/imago/retained/components/ui/label';
import { Plus, Settings2, Trash2, Pencil, AlertTriangle } from 'lucide-react';
import { cn } from '@/imago/retained/lib/utils';
import type { TaskStatusConfig, TaskStatusGroup } from './task-list-types';

const GROUP_LABELS: Record<TaskStatusGroup, string> = {
  todo: 'Not Started',
  in_progress: 'In Progress',
  done: 'Done',
};

const GROUP_COLORS: Record<TaskStatusGroup, string> = {
  todo: 'text-slate-600',
  in_progress: 'text-amber-600',
  done: 'text-green-600',
};

const GROUP_OPTIONS: { value: TaskStatusGroup; label: string }[] = [
  { value: 'todo', label: 'Not Started' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'done', label: 'Done' },
];

const COLOR_PRESETS = [
  { name: 'slate',  classes: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',   swatch: 'bg-slate-500' },
  { name: 'blue',   classes: 'bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300',       swatch: 'bg-blue-500' },
  { name: 'cyan',   classes: 'bg-cyan-100 text-cyan-700 dark:bg-cyan-900 dark:text-cyan-300',       swatch: 'bg-cyan-500' },
  { name: 'teal',   classes: 'bg-teal-100 text-teal-700 dark:bg-teal-900 dark:text-teal-300',       swatch: 'bg-teal-500' },
  { name: 'green',  classes: 'bg-green-100 text-green-700 dark:bg-green-900 dark:text-green-300',    swatch: 'bg-green-500' },
  { name: 'amber',  classes: 'bg-amber-100 text-amber-700 dark:bg-amber-900 dark:text-amber-300',    swatch: 'bg-amber-500' },
  { name: 'orange', classes: 'bg-orange-100 text-orange-700 dark:bg-orange-900 dark:text-orange-300', swatch: 'bg-orange-500' },
  { name: 'red',    classes: 'bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-300',            swatch: 'bg-red-500' },
  { name: 'pink',   classes: 'bg-pink-100 text-pink-700 dark:bg-pink-900 dark:text-pink-300',        swatch: 'bg-pink-500' },
  { name: 'purple', classes: 'bg-purple-100 text-purple-700 dark:bg-purple-900 dark:text-purple-300', swatch: 'bg-purple-500' },
  { name: 'violet', classes: 'bg-violet-100 text-violet-700 dark:bg-violet-900 dark:text-violet-300', swatch: 'bg-violet-500' },
  { name: 'indigo', classes: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900 dark:text-indigo-300', swatch: 'bg-indigo-500' },
];

interface StatusConfigManagerProps {
  pageId: string;
  statusConfigs: TaskStatusConfig[];
  onConfigsChanged: () => void;
  disabled?: boolean;
  /** The trigger's visible and accessible name; the v3 strip passes "Manage statuses" or "Edit statuses". */
  triggerLabel?: string;
}

export function StatusConfigManager({
  pageId,
  statusConfigs,
  onConfigsChanged,
  disabled = false,
  triggerLabel = 'Statuses',
}: StatusConfigManagerProps) {
  const [open, setOpen] = useState(false);
  // The add form opens by default each time the dialog opens (board state `adding`).
  const [adding, setAdding] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState(
    COLOR_PRESETS.find((preset) => preset.name === 'violet')?.classes ?? COLOR_PRESETS[0].classes,
  );
  const [newGroup, setNewGroup] = useState<TaskStatusGroup>('in_progress');
  const [editName, setEditName] = useState('');
  const [editColor, setEditColor] = useState('');
  const [editGroup, setEditGroup] = useState<TaskStatusGroup>('todo');
  const [deleteTarget, setDeleteTarget] = useState<TaskStatusConfig | null>(null);

  const handleAddStatus = async () => {
    if (!newName.trim()) return;

    try {
      await post(`/api/pages/${pageId}/tasks/statuses`, {
        name: newName.trim(),
        color: newColor,
        group: newGroup,
      });
      setNewName('');
      setAdding(false);
      onConfigsChanged();
    } catch {
      toast.error('Failed to add status');
    }
  };

  const handleUpdateStatus = async (config: TaskStatusConfig) => {
    try {
      await put(`/api/pages/${pageId}/tasks/statuses`, {
        statuses: statusConfigs.map(c =>
          c.id === config.id
            ? { ...c, name: editName.trim(), color: editColor, group: editGroup }
            : c
        ),
      });
      setEditingId(null);
      onConfigsChanged();
    } catch {
      toast.error('Failed to update status');
    }
  };

  const handleDeleteStatus = async (config: TaskStatusConfig) => {
    // Find a status to migrate tasks to (first status in same group, or first overall)
    const sameGroupStatuses = statusConfigs.filter(
      c => c.group === config.group && c.id !== config.id
    );
    const migrateTarget = sameGroupStatuses[0] || statusConfigs.find(c => c.id !== config.id);

    if (!migrateTarget) {
      toast.error('Cannot delete the last status');
      return;
    }

    try {
      await del(`/api/pages/${pageId}/tasks/statuses?statusId=${config.id}&migrateToSlug=${migrateTarget.slug}`);
      onConfigsChanged();
    } catch {
      toast.error('Failed to delete status');
    }
  };

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) setAdding(true);
  };

  const startEditing = (config: TaskStatusConfig) => {
    setEditingId(config.id);
    setEditName(config.name);
    setEditColor(config.color);
    setEditGroup(config.group);
  };

  // Group configs by group for display
  const groupedConfigs: Record<TaskStatusGroup, TaskStatusConfig[]> = {
    todo: [],
    in_progress: [],
    done: [],
  };
  for (const config of statusConfigs) {
    groupedConfigs[config.group]?.push(config);
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild disabled={disabled}>
        <Button variant="ghost" size="sm" className="h-8 gap-1">
          <Settings2 className="h-3.5 w-3.5" />
          <span>{triggerLabel}</span>
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Manage Status Categories</DialogTitle>
        </DialogHeader>

        <div className="space-y-4">
          {(['todo', 'in_progress', 'done'] as const).map(group => (
            <div key={group}>
              <h4 className={cn('text-xs font-semibold uppercase tracking-wide mb-2', GROUP_COLORS[group])}>
                {GROUP_LABELS[group]}
              </h4>
              <div className="space-y-1">
                {groupedConfigs[group].map(config => (
                  <div key={config.id} className="flex items-center gap-2 p-1.5 rounded hover:bg-muted/50 group">

                    {editingId === config.id ? (
                      <div className="flex-1 space-y-2">
                        <div className="flex items-center gap-2">
                          <Input
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                            className="h-7 text-sm"
                            autoFocus
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') handleUpdateStatus(config);
                              if (e.key === 'Escape') setEditingId(null);
                            }}
                          />
                          <Select value={editGroup} onValueChange={(v) => setEditGroup(v as TaskStatusGroup)}>
                            <SelectTrigger className="h-7 w-28 text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="todo">Not Started</SelectItem>
                              <SelectItem value="in_progress">In Progress</SelectItem>
                              <SelectItem value="done">Done</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {COLOR_PRESETS.map((preset) => (
                            <button
                              key={preset.name}
                              aria-label={preset.name}
                              className={cn(
                                'w-5 h-5 rounded border-2 transition-colors',
                                preset.swatch,
                                editColor === preset.classes ? 'border-primary' : 'border-transparent'
                              )}
                              onClick={() => setEditColor(preset.classes)}
                            />
                          ))}
                        </div>
                        <div className="flex gap-1 justify-end">
                          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setEditingId(null)}>
                            Cancel
                          </Button>
                          <Button size="sm" className="h-7 px-2 text-xs" onClick={() => handleUpdateStatus(config)}>
                            Save
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <Badge className={cn('text-xs', config.color)}>{config.name}</Badge>
                        <span className="text-xs text-muted-foreground font-mono truncate">{config.slug}</span>
                        <div className="ml-auto flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6"
                            aria-label={`Edit ${config.name}`}
                            title="Edit"
                            onClick={() => startEditing(config)}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6 text-destructive"
                            aria-label={`Delete ${config.name}`}
                            title="Delete"
                            onClick={() => setDeleteTarget(config)}
                            disabled={statusConfigs.length <= 1}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ))}

          {/* Add new status */}
          {adding ? (
            <div className="border rounded-lg p-3 space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="status-name" className="text-xs">Status name</Label>
                <Input
                  id="status-name"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Status name..."
                  autoFocus
                  className="h-8"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleAddStatus();
                    if (e.key === 'Escape') setAdding(false);
                  }}
                />
              </div>
              <div role="radiogroup" aria-label="Group" className="flex gap-1 rounded-lg bg-muted p-0.5 w-fit">
                {GROUP_OPTIONS.map((option) => {
                  const checked = newGroup === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      onClick={() => setNewGroup(option.value)}
                      className={cn(
                        'h-6 rounded-md px-2 text-xs',
                        checked ? 'bg-background font-medium shadow-sm' : 'text-muted-foreground',
                      )}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
              <div role="radiogroup" aria-label="Color" className="flex flex-wrap gap-1.5">
                {COLOR_PRESETS.map((preset) => {
                  const checked = newColor === preset.classes;
                  return (
                    <button
                      key={preset.name}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      aria-label={preset.name}
                      className={cn(
                        'w-6 h-6 rounded border-2 transition-colors',
                        preset.swatch,
                        checked ? 'border-primary' : 'border-transparent'
                      )}
                      onClick={() => setNewColor(preset.classes)}
                    />
                  );
                })}
              </div>
              <div className="flex gap-2 justify-end">
                <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>Cancel</Button>
                <Button size="sm" onClick={handleAddStatus} disabled={!newName.trim()}>Add Status</Button>
              </div>
            </div>
          ) : (
            <Button variant="outline" size="sm" className="w-full" onClick={() => setAdding(true)}>
              <Plus className="h-3.5 w-3.5 mr-1" />
              Add status
            </Button>
          )}
        </div>
      </DialogContent>

      {/* Delete confirmation dialog */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-destructive" />
              Delete status &ldquo;{deleteTarget?.name}&rdquo;?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Tasks using this status will be moved to another status in the same group.
              This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                if (deleteTarget) {
                  handleDeleteStatus(deleteTarget);
                  setDeleteTarget(null);
                }
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  );
}
