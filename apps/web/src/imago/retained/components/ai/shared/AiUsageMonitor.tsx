'use client';

import { useEffect } from 'react';
import { useAuth } from '@/imago/retained/hooks/useAuth';
import { useAiUsage, usePageAiUsage } from '@/imago/retained/hooks/useAiUsage';
import { Progress } from '@/imago/retained/components/ui/progress';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/imago/retained/components/ui/tooltip';
import { Activity, DollarSign, Database, AlertCircle } from 'lucide-react';
import { cn } from '@/imago/retained/lib/utils';
import { useSocketStore } from '@/imago/retained/stores/useSocketStore';
import type { CreditsEventPayload } from '@/imago/retained-adapters/ui-contracts';
import { getUserFacingModelName } from '@/imago/retained/lib/ai/core/ai-providers-config';

interface AiUsageMonitorProps {
  conversationId?: string | null | undefined;
  pageId?: string | null | undefined;
  className?: string;
  compact?: boolean;
}

/**
 * AI Usage Monitor Component
 *
 * Displays real-time token usage, context window visualization, and cost estimation
 * for active AI conversations in PageSpace.
 *
 * Usage:
 * - For Global Assistant: pass `conversationId`
 * - For Page AI: pass both `conversationId` and `pageId` (will prioritize conversationId)
 */
export function AiUsageMonitor({ conversationId, pageId, className, compact = false }: AiUsageMonitorProps) {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const connect = useSocketStore((state) => state.connect);
  const socket = useSocketStore((state) => state.socket);

  // Use conversation-based tracking for Global Assistant
  const { usage: conversationUsage, isLoading: conversationLoading, isError: conversationError, mutate: mutateConversation } = useAiUsage(
    conversationId
  );

  // Use page-based tracking for Page AI (fallback)
  const { usage: pageUsage, isLoading: pageLoading, isError: pageError, mutate: mutatePage } = usePageAiUsage(
    !conversationId ? pageId : null // Only query if no conversationId
  );

  // Ensure socket connection is initiated
  useEffect(() => {
    connect();
  }, [connect]);

  // Socket.IO listener for real-time usage updates. A `credits:updated` event fires
  // after an AI call settles (it carries the new balance for the header widget); we
  // piggyback on it as a "a call just completed, refresh my token/context view" ping.
  // Reactive to `socket` so the listener is registered once the async connection completes.
  useEffect(() => {
    if (!socket) return;

    const handleCreditsUpdated = (payload: CreditsEventPayload) => {
      // Skip events scoped to a different conversation or page (the AI-stream emitters
      // set these hints; the funding emitter omits them, so unscoped events refresh).
      // Only compare an id this monitor is actually scoped to: in page-agent mode
      // conversationId is undefined here, so we must not drop events that carry one.
      if (conversationId && payload.conversationId && payload.conversationId !== conversationId) return;
      if (pageId && payload.pageId && payload.pageId !== pageId) return;

      if (conversationId) {
        mutateConversation();
      } else if (pageId) {
        mutatePage();
      }
    };

    socket.on('credits:updated', handleCreditsUpdated);

    return () => {
      socket.off('credits:updated', handleCreditsUpdated);
    };
  }, [socket, conversationId, pageId, mutateConversation, mutatePage]);

  // Determine which data to use
  const usage = conversationId ? conversationUsage : pageUsage;
  const isLoading = conversationId ? conversationLoading : pageLoading;
  const isError = conversationId ? conversationError : pageError;

  // Handle error state
  if (isError) {
    return (
      <div className={cn('text-xs text-destructive flex items-center gap-1', className)}>
        <AlertCircle className="h-3 w-3" />
        <span>Failed to load usage data</span>
      </div>
    );
  }

  // Don't render if no conversation/page or loading or no usage data
  if ((!conversationId && !pageId) || isLoading || !usage) {
    return null;
  }

  // Determine color based on REAL context usage (not billing tokens)
  const getContextColor = (percent: number) => {
    if (percent < 50) return 'text-green-600 dark:text-green-400';
    if (percent < 75) return 'text-yellow-600 dark:text-yellow-400';
    if (percent < 90) return 'text-orange-600 dark:text-orange-400';
    return 'text-red-600 dark:text-red-400';
  };

  const getProgressColor = (percent: number) => {
    if (percent < 50) return 'bg-green-500';
    if (percent < 75) return 'bg-yellow-500';
    if (percent < 90) return 'bg-orange-500';
    return 'bg-red-500';
  };

  // Extract context and billing data
  const contextUsagePercent = usage.context.usagePercent;
  const contextSize = usage.context.currentSize;
  const contextWindow = usage.context.windowSize;
  const messagesInContext = usage.context.messagesInContext;
  const wasTruncated = usage.context.wasTruncated;

  const formatNumber = (num: number) => {
    if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
    if (num >= 1000) return `${(num / 1000).toFixed(1)}K`;
    return num.toString();
  };

  const formatCost = (cost: number) => {
    if (cost === 0) return 'Free';
    if (cost < 0.01) return `$${cost.toFixed(4)}`;
    return `$${cost.toFixed(2)}`;
  };

  if (compact) {
    return (
      <TooltipProvider>
        <div className={cn('flex items-center gap-2 text-xs', className)}>
          {/* Context Window Usage - Show tokens/window instead of percentage */}
          <Tooltip>
            <TooltipTrigger asChild>
              <div className="flex items-center gap-1">
                <Database className="h-3 w-3 text-muted-foreground" />
                <span className={cn('font-mono', getContextColor(contextUsagePercent))}>
                  {formatNumber(contextSize)}/{formatNumber(contextWindow)}
                </span>
              </div>
            </TooltipTrigger>
            <TooltipContent>
              <p>Context: {formatNumber(contextSize)} / {formatNumber(contextWindow)} tokens ({contextUsagePercent}%)</p>
              <p className="text-xs text-muted-foreground">{messagesInContext} messages in context</p>
              {wasTruncated && (
                <p className="text-xs text-amber-500">⚠️ Context truncated</p>
              )}
            </TooltipContent>
          </Tooltip>

          {/* Session Cost — admin only */}
          {isAdmin && usage.billing.cost > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <div className="flex items-center gap-1">
                  <DollarSign className="h-3 w-3 text-muted-foreground" />
                  <span className="font-mono text-muted-foreground">{formatCost(usage.billing.cost)}</span>
                </div>
              </TooltipTrigger>
              <TooltipContent>
                <p>Session cost: {formatCost(usage.billing.cost)}</p>
                <p className="text-xs text-muted-foreground">Total tokens billed: {formatNumber(usage.billing.totalTokens)}</p>
                <p className="text-xs text-muted-foreground">Model: {getUserFacingModelName(usage.provider, usage.model)}</p>
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      </TooltipProvider>
    );
  }

  return (
    <TooltipProvider>
      <div className={cn('flex flex-col gap-2 p-3 rounded-lg border bg-card text-card-foreground', className)}>
        {/* Header */}
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span className="font-medium">AI Usage</span>
          <span className="font-mono">{getUserFacingModelName(usage.provider, usage.model)}</span>
        </div>

        {/* Context Window (Real Usage) - Show tokens/window instead of percentage */}
        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">Context Window</span>
            <span className={cn('font-mono font-medium', getContextColor(contextUsagePercent))}>
              {formatNumber(contextSize)} / {formatNumber(contextWindow)}
            </span>
          </div>
          <div className="relative">
            <Progress
              value={contextUsagePercent}
              className="h-2"
              indicatorClassName={getProgressColor(contextUsagePercent)}
            />
          </div>
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="font-mono">{contextUsagePercent}% used</span>
            <span className="font-mono">{messagesInContext} messages</span>
          </div>
          {wasTruncated && (
            <p className="text-xs text-amber-500">⚠️ Older messages truncated</p>
          )}
        </div>

        {/* Session Billing */}
        <div className="pt-2 border-t space-y-1">
          <div className="text-xs text-muted-foreground mb-1">Session Billing</div>
          <div className="grid grid-cols-2 gap-2">
            <Tooltip>
              <TooltipTrigger asChild>
                <div className="flex items-center gap-1.5 text-xs">
                  <Activity className="h-3.5 w-3.5 text-blue-500" />
                  <div className="flex flex-col">
                    <span className="text-muted-foreground">Input</span>
                    <span className="font-mono font-medium">{formatNumber(usage.billing.inputTokens)}</span>
                  </div>
                </div>
              </TooltipTrigger>
              <TooltipContent>
                <p>Total input tokens billed across all API calls</p>
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <div className="flex items-center gap-1.5 text-xs">
                  <Activity className="h-3.5 w-3.5 text-purple-500" />
                  <div className="flex flex-col">
                    <span className="text-muted-foreground">Output</span>
                    <span className="font-mono font-medium">{formatNumber(usage.billing.outputTokens)}</span>
                  </div>
                </div>
              </TooltipTrigger>
              <TooltipContent>
                <p>Total output tokens billed across all API calls</p>
              </TooltipContent>
            </Tooltip>
          </div>

          {/* Cost — admin only */}
          {isAdmin && usage.billing.cost > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <div className="flex items-center justify-between pt-1 text-xs">
                  <span className="text-muted-foreground">Total Cost</span>
                  <span className="font-mono font-medium">{formatCost(usage.billing.cost)}</span>
                </div>
              </TooltipTrigger>
              <TooltipContent>
                <p>Total cost for this conversation</p>
                <p className="text-xs text-muted-foreground">Powered by: {getUserFacingModelName(usage.provider, usage.model)}</p>
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      </div>
    </TooltipProvider>
  );
}
