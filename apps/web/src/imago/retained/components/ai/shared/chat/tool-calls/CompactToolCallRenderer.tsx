import { PagePreviewCard } from './PagePreviewCard';
import React, { memo, useMemo } from 'react';
import { useControllableState } from '@radix-ui/react-use-controllable-state';
import {
  FolderOpen,
  Plus,
  Edit,
  Trash,
  Database,
  Eye,
  Search,
  Move,
  RotateCcw,
  FilePlus,
  ChevronRight,
  ChevronDown,
  CheckCircle,
  AlertCircle,
  Loader2,
  Clock,
  Bot,
  MessageSquare
} from 'lucide-react';

import { type TreeItem } from './PageTreeRenderer';
import { TaskRenderer } from './TaskRenderer';
import { GeneratedImageRenderer } from './GeneratedImageRenderer';
import { TASK_TOOL_NAMES } from '@/components/ai/shared/chat/useAggregatedTasks';
import { PageAgentConversationRenderer } from '@/imago/retained/components/ai/page-agents/PageAgentConversationRenderer';
import { AssistantEnvironmentRecovery } from './AssistantEnvironmentRecovery';
import { EnvApprovalCard } from '../env-approval/EnvApprovalCard';
import { EnvironmentChangeCard } from '../environment-change/EnvironmentChangeCard';
import { AskUserQuestionCard } from '../ask-user/AskUserQuestionCard';
import { renderToolContent } from './registry';
import { computeFileDiff, isLineChangeCounts } from '@pagespace/lib/utils/compact-line-diff';
import { compactDiffStats, isCompactLineDiff } from './RichDiffRenderer';
import { reportedFailure } from './tool-failure';
import { describeToolCall, formatToolName } from '@/lib/ai/tools/tool-labels';
import { maskSecretsInText } from '@/lib/ai/tools/mask-secrets';
import { dispatchToolCall, resolveIntegrationToolLabel } from './tool-call-dispatch';

export interface ToolPart {
  type: string;
  toolName?: string;
  toolCallId?: string;
  state?: 'input-streaming' | 'input-available' | 'output-available' | 'output-error' | 'done' | 'streaming';
  input?: unknown;
  output?: unknown;
  errorText?: string;
}

interface CompactToolCallRendererProps {
  part: ToolPart;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}

// Count pages in a tree structure (used by the compact one-line summary)
const countPages = (items: TreeItem[]): number => {
  return items.reduce((count, item) => {
    return count + 1 + (item.children ? countPages(item.children) : 0);
  }, 0);
};

const changeSummary = (added: number, removed: number): string => (added === 0 && removed === 0 ? 'No change' : `+${added} −${removed}`);

// Helper for safe JSON parsing
const safeJsonParse = (value: unknown): Record<string, unknown> | null => {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (typeof value === 'object' && value !== null) {
    return value as Record<string, unknown>;
  }
  return null;
};

// Compact one-line preview for send_channel_message
/** The fields a title is built from. */
const SUBJECT_FIELDS = ['title', 'name', 'currentTitle', 'currentName', 'dir', 'driveSlug', 'owner', 'repo', 'path', 'channel', 'command', 'url'] as const;

const withMaskedSubjects = (input: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(SUBJECT_FIELDS.map((field) => [field, typeof input[field] === 'string' ? maskSecretsInText(input[field]) : input[field]]));

const getSendChannelMessagePreview = (
  parsedInput: Record<string, unknown> | null,
  parsedOutput: Record<string, unknown>
): string | null => {
  const outputPreview = parsedOutput.messagePreview;
  if (typeof outputPreview === 'string' && outputPreview.trim().length > 0) {
    return outputPreview.trim();
  }

  const inputContent = parsedInput?.content;
  if (typeof inputContent === 'string' && inputContent.trim().length > 0) {
    return inputContent.trim();
  }

  return null;
};

// Tool name mapping (moved outside component to avoid recreation)
export const TOOL_NAME_MAP: Record<string, string> = {
  'ask_agent': 'Ask Agent',
  'ask_user': 'Question',
  'request_env_approval': 'Approval',
  'create_environment': 'New Environment',
  'switch_environment': 'Switch Environment',
  'list_drives': 'List Drives',
  'list_pages': 'List Pages',
  'read_page': 'Read',
  'replace_lines': 'Replace',
  'insert_content': 'Insert',
  'copy_content': 'Copy',
  'create_page': 'Create',
  'rename_page': 'Rename',
  'send_channel_message': 'Send Message',
  'notify_user': 'Notify You',
  'trash_page': 'Trash',
  'trash_drive': 'Trash Drive',
  'restore_page': 'Restore',
  'restore_drive': 'Restore Drive',
  'move_page': 'Move',
  'list_trash': 'List Trash',
  'readFile': 'Read File',
  'writeFile': 'Write File',
  'editFile': 'Edit File'
};

/**
 * Computes everything CompactToolCallRendererInternal needs to render a
 * tool call's icon/title/summary/expanded-content, extracted so
 * CompactToolRunGroup can render a length-1 run identically to a standalone
 * row without duplicating this logic. `isExpanded` is taken as an external
 * parameter (rather than owned internally) so a run's own expand state can
 * drive it directly.
 */
export function useCompactToolCallDisplay(part: ToolPart, toolName: string, isExpanded: boolean) {
  const state = part.state;
  const input = part.input;
  const output = part.output;
  const error = part.errorText;

  // Memoize parsed input
  const parsedInput = useMemo(() => safeJsonParse(input), [input]);

  // Memoize parsed output
  const parsedOutput = useMemo(() => safeJsonParse(output), [output]);

  // Memoize tool icon
  const toolIcon = useMemo(() => {
    const iconClass = "h-3 w-3";
    switch (toolName) {
      case 'ask_agent':
        return <Bot className={iconClass} />;
      case 'list_drives':
        return <Database className={iconClass} />;
      case 'list_pages':
        return <FolderOpen className={iconClass} />;
      case 'read_page':
      case 'readFile':
        return <Eye className={iconClass} />;
      case 'send_channel_message':
        return <MessageSquare className={iconClass} />;
      case 'replace_lines':
      case 'insert_content':
      case 'copy_content':
      case 'writeFile':
      case 'editFile':
        return <Edit className={iconClass} />;
      case 'create_page':
        return <Plus className={iconClass} />;
      case 'rename_page':
        return <FilePlus className={iconClass} />;
      case 'trash_page':
      case 'trash_drive':
        return <Trash className={iconClass} />;
      case 'restore_page':
      case 'restore_drive':
        return <RotateCcw className={iconClass} />;
      case 'move_page':
        return <Move className={iconClass} />;
      case 'list_trash':
        return <Trash className={iconClass} />;
      default:
        return <Search className={iconClass} />;
    }
  }, [toolName]);

  // Memoize status icon
  const statusIcon = useMemo(() => {
    const iconClass = "h-3 w-3";
    switch (state) {
      case 'output-available':
      case 'done':
        return error || reportedFailure(parsedOutput) ? <AlertCircle className={`${iconClass} text-red-500`} /> : <CheckCircle className={`${iconClass} text-green-500`} />;
      case 'input-available':
      case 'streaming':
        return <Loader2 className={`${iconClass} text-primary animate-spin`} />;
      case 'output-error':
        return <AlertCircle className={`${iconClass} text-red-500`} />;
      default:
        return <Clock className={`${iconClass} text-gray-400`} />;
    }
  }, [state, error, parsedOutput]);

  // Memoize formatted tool name
  const formattedToolName = useMemo(() => {
    return (
      resolveIntegrationToolLabel(toolName) ||
      TOOL_NAME_MAP[toolName] ||
      formatToolName(toolName)
    );
  }, [toolName]);

  // Memoize descriptive title
  const descriptiveTitle = useMemo(() => {
    if (!parsedInput) return formattedToolName;

    const params = withMaskedSubjects(parsedInput);

    // File-based tools
    if (['read_page', 'replace_lines', 'insert_content', 'list_pages'].includes(toolName)) {
      if (params.title) return `${formattedToolName}: "${params.title}"`;
      if (params.dir) return `${formattedToolName}: ${params.dir}`;
    }

    // Title-based tools
    if (['create_page', 'move_page'].includes(toolName)) {
      if (params.title) return `${formattedToolName}: "${params.title}"`;
      if (params.name) return `${formattedToolName}: "${params.name}"`;
    }

    // Rename uses currentTitle for display (title is the new name)
    if (toolName === 'rename_page') {
      if (params.currentTitle) return `${formattedToolName}: "${params.currentTitle}"`;
    }

    // Trash/Restore (per-entity verb tools)
    if (['trash_page', 'trash_drive', 'restore_page', 'restore_drive'].includes(toolName)) {
      if (params.title || params.name) return `${formattedToolName}: "${params.title || params.name}"`;
    }

    // Drive-based tools - show which drive
    if (['list_pages', 'list_trash'].includes(toolName)) {
      if (params.driveSlug) return `${formattedToolName}: "${params.driveSlug}"`;
    }

    // Drive creation
    if (toolName === 'create_drive') {
      if (params.name) return `${formattedToolName}: "${params.name}"`;
    }

    // Drive rename - show current name
    if (toolName === 'rename_drive') {
      if (params.currentName) return `${formattedToolName}: "${params.currentName}"`;
    }

    if (params.owner && params.repo && typeof params.owner === 'string' && typeof params.repo === 'string') {
      const suffix = params.path && typeof params.path === 'string' ? `/${params.path}` : '';
      return `${formattedToolName}: ${params.owner}/${params.repo}${suffix}`;
    }
    if (params.channel && typeof params.channel === 'string') {
      return `${formattedToolName}: ${params.channel}`;
    }
    if (params.repo && typeof params.repo === 'string') {
      return `${formattedToolName}: ${params.repo}`;
    }
    return describeToolCall(toolName, { path: params.path, command: params.command, url: params.url }, formattedToolName);
  }, [parsedInput, formattedToolName, toolName]);

  // Memoize compact summary
  const compactSummary = useMemo((): string => {
    if (error) return 'Failed';

    if (state === 'output-available' || state === 'done') {
      if (!parsedOutput) return 'Done';

      const result = parsedOutput as Record<string, unknown>;

      const failure = reportedFailure(result);
      if (failure) return failure;

      if (toolName === 'ask_agent' && result.response) {
        const text = maskSecretsInText(String(result.response));
        return text.length > 30 ? text.substring(0, 27) + '...' : text;
      }

      // Very compact summaries
      if (toolName === 'list_drives' && result.drives) {
        return `${(result.drives as unknown[]).length} drives`;
      }

      if (toolName === 'list_pages') {
        if (result.count !== undefined) return `${result.count} pages`;
        if (result.tree) {
          const pageCount = countPages((result.tree as TreeItem[]) || []);
          return `${pageCount} pages`;
        }
      }

      if (toolName === 'read_page') {
        const title = (result.title as string) || 'page';
        return title.length > 20 ? title.substring(0, 17) + '...' : title;
      }

      if (toolName === 'send_channel_message') {
        const preview = getSendChannelMessagePreview(parsedInput, result);
        if (preview) {
          const shown = maskSecretsInText(preview);
          return shown.length > 30 ? shown.substring(0, 27) + '...' : shown;
        }
      }

      if (isLineChangeCounts(result.changes)) return changeSummary(result.changes.added, result.changes.removed);

      if (isCompactLineDiff(result.diff)) {
        const { additions, deletions } = compactDiffStats(result.diff);
        if (result.diff.finalNewline && additions + deletions === 0) return 'Edited';
        return changeSummary(additions, deletions);
      }

      if (toolName === 'writeFile' && result.created === true && typeof parsedInput?.content === 'string') {
        return `+${computeFileDiff('', parsedInput.content).addedCount}`;
      }

      if (result.message) {
        const msg = maskSecretsInText(String(result.message));
        return msg.length > 30 ? msg.substring(0, 27) + '...' : msg;
      }

      if (result.title) {
        const title = maskSecretsInText(String(result.title));
        return title.length > 20 ? title.substring(0, 17) + '...' : title;
      }

      return 'Complete';
    }

    if (state === 'input-available' || state === 'streaming') {
      return 'Running...';
    }

    return 'Pending';
  }, [error, state, parsedInput, parsedOutput, toolName]);

  // Expanded details — delegate the rich body to the shared tool renderer
  // registry so compact has full parity with the main transcript.
  const expandedDetails = useMemo(() => {
    if (!isExpanded) return null;

    const richContent = renderToolContent({ toolName, parsedInput, parsedOutput, output, error });

    return (
      <div className="mt-1 max-w-full break-words">
        {richContent ? (
          <div className="text-[10px]">{richContent}</div>
        ) : (
          <div className="p-1.5 bg-gray-50 dark:bg-gray-800/50 rounded text-[10px]">
            <span className="text-gray-500 dark:text-gray-400">
              {state === 'input-streaming' || state === 'streaming' ? 'Processing...' :
               state === 'input-available' ? 'Waiting for result...' : 'Completed'}
            </span>
          </div>
        )}
      </div>
    );
  }, [isExpanded, toolName, parsedInput, parsedOutput, output, error, state]);

  return { state, toolIcon, statusIcon, descriptiveTitle, compactSummary, expandedDetails };
}

// Internal renderer component with hooks
const CompactToolCallRendererInternal: React.FC<{ part: ToolPart; toolName: string; expanded?: boolean; onExpandedChange?: (expanded: boolean) => void }> = memo(function CompactToolCallRendererInternal({ part, toolName, expanded: expandedProp, onExpandedChange }) {
  // Decide controlled-ness once, based on whether onExpandedChange is
  // provided at all (not on expandedProp's value): useControllableState
  // treats `prop === undefined` as "uncontrolled" and warns the moment it
  // flips to a boolean for the same instance. When a caller opts into
  // control, `prop` must be a boolean from the very first render — never
  // undefined — so this instance never actually switches modes. See the
  // identical fix in ToolCallRenderer.tsx's collapsibleProps.
  const [isExpanded, setIsExpanded] = useControllableState({
    prop: onExpandedChange ? (expandedProp ?? false) : undefined,
    defaultProp: false,
    onChange: onExpandedChange,
  });
  const toggleExpanded = () => setIsExpanded(!isExpanded);

  const { toolIcon, statusIcon, descriptiveTitle, compactSummary, expandedDetails } = useCompactToolCallDisplay(part, toolName, Boolean(isExpanded));

  return (
    <div className="max-w-full text-xs">
      {/* Imago C v3 (C-Files-Doc): one 22px row per tool call, 12px, no box. */}
      <button
        type="button"
        onClick={toggleExpanded}
        aria-expanded={isExpanded}
        className="-mx-1 flex h-[22px] w-[calc(100%+0.5rem)] max-w-none items-center gap-1.5 rounded-[5px] px-1 text-left text-foreground/80 transition-colors hover:bg-muted/40"
      >
        {isExpanded ? <ChevronDown className="h-3 w-3 flex-shrink-0" /> : <ChevronRight className="h-3 w-3 flex-shrink-0" />}
        <div className="flex-shrink-0">{toolIcon}</div>
        <span className="font-medium truncate flex-1 min-w-0" title={descriptiveTitle}>{descriptiveTitle}</span>
        <div className="flex-shrink-0">{statusIcon}</div>
        <span className="text-gray-500 dark:text-gray-400 truncate max-w-[80px] min-w-0">
          {compactSummary}
        </span>
      </button>

      {expandedDetails}
    </div>
  );
});

export const CompactToolCallRenderer: React.FC<CompactToolCallRendererProps> = memo(function CompactToolCallRenderer({ part, expanded, onExpandedChange }) {
  const dispatch = dispatchToolCall(part, TASK_TOOL_NAMES);

  switch (dispatch.kind) {
    case 'assistant_default_unavailable':
      return <AssistantEnvironmentRecovery recovery={dispatch.recovery} operation={dispatch.operation} />;
    case 'hidden':
      return null;
    case 'task':
      return <TaskRenderer part={dispatch.part} />;
    case 'agent':
      return <PageAgentConversationRenderer part={dispatch.part} />;
    case 'env_approval':
      return <EnvApprovalCard part={dispatch.part} />;
    case 'environment_change':
      return <EnvironmentChangeCard part={dispatch.part} tool={dispatch.tool} />;
    case 'question':
      return <AskUserQuestionCard part={dispatch.part} />;
    case 'page_preview':
      return dispatch.part.state === 'output-available' || dispatch.part.state === 'done' || dispatch.part.state === 'output-error'
        ? <PagePreviewCard output={dispatch.part.output} />
        : <p className="my-2 text-sm text-muted-foreground" role="status">Preparing page preview…</p>;
    case 'image':
      return <GeneratedImageRenderer part={dispatch.part} />;
    case 'generic':
      return (
        <CompactToolCallRendererInternal
          part={dispatch.part}
          toolName={dispatch.toolName}
          expanded={expanded}
          onExpandedChange={onExpandedChange}
        />
      );
  }
});
