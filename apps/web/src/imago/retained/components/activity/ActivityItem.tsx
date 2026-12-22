'use client';

import { useState } from 'react';
import { formatDistanceToNow, format } from 'date-fns';
import { Bot, FileText } from 'lucide-react';
import { Avatar, AvatarFallback, AvatarImage } from '@/imago/retained/components/ui/avatar';
import { Badge } from '@/imago/retained/components/ui/badge';
import { Button } from '@/imago/retained/components/ui/button';
import { RollbackConfirmDialog } from './RollbackConfirmDialog';
import { RollbackToPointDialog } from './RollbackToPointDialog';
import { toast } from 'sonner';
import { post } from '@/imago/retained/lib/auth/auth-fetch';
import { operationConfig, resourceTypeIcons, defaultOperationConfig } from './constants';
import { fieldChanges } from './field-changes';
import { getInitials } from './utils';
import { AgentBadge } from '@/imago/retained/components/shared/AgentBadge';
import { getUserFacingModelName } from '@/imago/retained/lib/ai/core/ai-providers-config';
import type { ActivityLog } from './types';
import type { ActivityActionPreview, ActivityActionResult } from '@/imago/retained/types/activity-actions';

export type RollbackContext = 'page' | 'drive' | 'user_dashboard';

interface ActivityItemProps {
  activity: ActivityLog;
  context?: RollbackContext;
  onRollback?: (activityId: string, force: boolean) => Promise<ActivityActionResult>;
  onRollbackToPointSuccess?: () => void;
  /** A later change already undid this one (the log links it back). */
  rolledBack?: boolean;
  /** The drive the change happened in, when the caller knows its name. */
  driveName?: string;
}

export function ActivityItem({ activity, context, onRollback, onRollbackToPointSuccess, rolledBack = false, driveName }: ActivityItemProps) {
  const [showConfirm, setShowConfirm] = useState(false);
  const [showRollbackToPoint, setShowRollbackToPoint] = useState(false);
  const [preview, setPreview] = useState<ActivityActionPreview | null>(null);

  const displayOperation = activity.operation === 'rollback'
    ? activity.rollbackSourceOperation || activity.operation
    : activity.operation;
  const opConfig = operationConfig[activity.operation] || defaultOperationConfig;
  const dialogOperation = operationConfig[displayOperation]?.label || displayOperation;
  const OpIcon = opConfig.icon;
  const ResourceIcon = resourceTypeIcons[activity.resourceType] || FileText;

  const actorName = activity.user?.name || activity.actorDisplayName || activity.actorEmail;
  const actorImage = activity.user?.image;
  const diffs = fieldChanges(activity);

  // All activities (including rollbacks) can be undone via the unified rollback endpoint; a row
  // that was already undone has nothing left to roll back.
  const canRollback = Boolean(context && onRollback) && !rolledBack;

  const handleActionClick = async () => {
    if (!context) return;

    try {
      // All undo operations go through /rollback - server handles rollback-of-rollback
      const data = await post<{ preview?: ActivityActionPreview }>(`/api/activities/${activity.id}/rollback`, { context, dryRun: true });
      setPreview(data.preview ?? null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to load rollback preview');
      setPreview({
        action: 'rollback',
        canExecute: false,
        reason: 'Preview unavailable. Please try again.',
        warnings: [],
        hasConflict: false,
        conflictFields: [],
        requiresForce: false,
        isNoOp: false,
        currentValues: null,
        targetValues: null,
        changes: [],
        affectedResources: [],
      });
    }
    setShowConfirm(true);
  };

  const handleConfirm = async (force: boolean) => {
    if (!onRollback) {
      throw new Error('Rollback is not available');
    }
    return onRollback(activity.id, force);
  };

  return (
    <>
    <div className="flex items-start gap-2 sm:gap-4 py-4 border-b last:border-b-0 group">
      {/* Avatar */}
      <Avatar className="h-8 w-8 sm:h-10 sm:w-10 shrink-0">
        <AvatarImage src={actorImage || undefined} alt={actorName} />
        <AvatarFallback>{getInitials(activity.actorDisplayName, activity.actorEmail)}</AvatarFallback>
      </Avatar>

      {/* Content */}
      <div className="flex-1 min-w-0 space-y-1 overflow-hidden">
        <div className="flex flex-wrap items-center gap-1 sm:gap-2">
          <span className="font-medium text-sm truncate max-w-[120px] sm:max-w-none">{actorName}</span>
          <AgentBadge accountType={activity.user?.accountType} />
          <Badge variant={opConfig.variant} className="text-xs shrink-0">
            <OpIcon className="h-3 w-3 mr-1" />
            {opConfig.label}
          </Badge>
          {activity.isAiGenerated && (
            <Badge variant="outline" className="text-xs gap-1 max-w-[100px] sm:max-w-[150px]">
              <Bot className="h-3 w-3 shrink-0" />
              <span className="truncate">{getUserFacingModelName(activity.aiProvider, activity.aiModel)}</span>
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <ResourceIcon className="h-4 w-4 shrink-0" />
          <span className="truncate">
            {activity.resourceTitle || activity.resourceType}
          </span>
          {driveName && <span className="shrink-0 text-xs">in {driveName}</span>}
        </div>

        {/* Changed fields */}
        {activity.updatedFields && activity.updatedFields.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {activity.updatedFields.map((field) => (
              <Badge key={field} variant="outline" className="font-mono text-[11px] font-normal">
                {field}
              </Badge>
            ))}
          </div>
        )}

        {/* Before and after, where the log recorded both */}
        {diffs.length > 0 && (
          <div className="font-mono text-xs space-y-0.5 overflow-hidden">
            {diffs.map((diff) => (
              <div key={diff.field} className="truncate text-muted-foreground">
                <div><span className="text-destructive">−</span> {diff.field}: {diff.before}</div>
                <div><span className="text-foreground">+</span> {diff.field}: {diff.after}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Timestamp and Actions */}
      <div className="flex flex-col items-end gap-1 shrink-0">
        <div className="text-xs text-muted-foreground shrink-0 text-right">
          <div className="hidden sm:block">{format(new Date(activity.timestamp), 'h:mm a')}</div>
          <div className="text-muted-foreground/60">
            {formatDistanceToNow(new Date(activity.timestamp), { addSuffix: true })}
          </div>
        </div>

        {rolledBack && (
          <Badge variant="outline" className="text-xs">Rolled back</Badge>
        )}

        {canRollback && (
          <div className="flex items-center gap-1">
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => handleActionClick()}>
              Undo this
            </Button>
            <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setShowRollbackToPoint(true)}>
              Roll back to here
            </Button>
          </div>
        )}
      </div>
    </div>

    <RollbackConfirmDialog
      open={showConfirm}
      onOpenChange={setShowConfirm}
      resourceTitle={activity.resourceTitle}
      operation={dialogOperation}
      timestamp={activity.timestamp}
      preview={preview}
      onConfirm={handleConfirm}
    />

    {context && (
      <RollbackToPointDialog
        open={showRollbackToPoint}
        onOpenChange={setShowRollbackToPoint}
        activityId={activity.id}
        context={context}
        onSuccess={onRollbackToPointSuccess}
      />
    )}
    </>
  );
}
