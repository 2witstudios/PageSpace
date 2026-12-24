/**
 * Shared tool-call dispatch logic, used identically by ToolCallRenderer and
 * CompactToolCallRenderer to decide which component should render a given
 * tool part before either reaches its own (surface-specific) generic
 * rendering path.
 */

import {
  assistantEnvironmentRecoverySchema,
  isAssistantDefaultUnavailable,
  type AssistantEnvironmentRecovery,
} from '@pagespace/lib/drive-envs/env-contract';
import { isHiddenTool } from './tool-significance';
import { isIntegrationTool, parseIntegrationToolName } from '@pagespace/lib/integrations/converter/ai-sdk';
import { getBuiltinProvider } from '@pagespace/lib/integrations/providers/builtin-providers';
import { ASK_USER_TOOL_NAME } from '@/lib/ai/tools/ask-user-tools';
import { REQUEST_ENV_APPROVAL_TOOL_NAME } from '@/imago/retained/lib/ai/tools/env-approval-tools';
import { isEnvironmentChangeToolName, type EnvironmentChangeToolName } from '@pagespace/lib/drive-envs/environment-change-wire';

// Not imported from image-generation-tools.ts: that module pulls in the DB
// client and billing services (server-only) and must never reach the client
// bundle. Matches the existing 'ask_agent' literal below.
const GENERATE_IMAGE_TOOL_NAME = 'generate_image';

export interface DispatchToolPart {
  type: string;
  toolName?: string;
  toolCallId?: string;
  state?: 'input-streaming' | 'input-available' | 'output-available' | 'output-error' | 'done' | 'streaming';
  input?: unknown;
  output?: unknown;
  errorText?: string;
}

export type EnvironmentRecoveryOperation = 'git' | 'copy' | 'worker' | 'sandbox';

export type ToolCallDispatchResult<TPart extends DispatchToolPart> =
  | { kind: 'hidden' }
  | { kind: 'assistant_default_unavailable'; recovery: AssistantEnvironmentRecovery; operation: EnvironmentRecoveryOperation }
  | { kind: 'task'; part: TPart }
  | { kind: 'agent'; part: TPart }
  | { kind: 'question'; part: TPart }
  /** The Tier B approval click for a local environment (GA wave 2) — a full-width card like a question. */
  | { kind: 'env_approval'; part: TPart }
  /** An environment change the person allows or denies: a full-width card like the approval. */
  | { kind: 'environment_change'; part: TPart; tool: EnvironmentChangeToolName }
  | { kind: 'page_preview'; part: TPart }
  | { kind: 'image'; part: TPart }
  | { kind: 'generic'; part: TPart; toolName: string };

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

function recoveryOperation(toolName: string): EnvironmentRecoveryOperation | undefined {
  if (toolName === 'spawn_session') return 'worker';
  if (toolName === 'copy_content') return 'copy';
  if (toolName.startsWith('git_') || toolName.startsWith('gh_')) return 'git';
  if (['bash', 'readFile', 'writeFile', 'editFile', 'list_environments'].includes(toolName)) return 'sandbox';
}

/**
 * Resolves which renderer a tool part should go through: hidden (tool
 * discovery calls like tool_search), a task tool, ask_agent, or the generic
 * per-surface renderer. Unwraps the execute_tool indirection first (its
 * `input.tool_name` carries the real tool name), matching what both
 * ToolCallRenderer and CompactToolCallRenderer already did independently.
 */
export function dispatchToolCall<TPart extends DispatchToolPart>(
  part: TPart,
  taskToolNames: Set<string>
): ToolCallDispatchResult<TPart> {
  let toolName = part.toolName || part.type?.replace('tool-', '') || 'unknown_tool';
  let resolvedPart: TPart = part;

  if (isHiddenTool(toolName)) return { kind: 'hidden' };

  if (toolName === 'execute_tool') {
    const raw = safeJsonParse(part.input);
    const innerName = typeof raw?.tool_name === 'string' ? raw.tool_name : null;
    if (innerName) {
      toolName = innerName;
      resolvedPart = { ...part, input: raw?.parameters ?? {} };
    }
  }

  if (isHiddenTool(toolName)) return { kind: 'hidden' };

  const operation = recoveryOperation(toolName);
  if (operation) {
    const parsed = safeJsonParse(part.output);
    const output = isAssistantDefaultUnavailable(parsed) ? parsed : safeJsonParse(parsed?.result);
    if (isAssistantDefaultUnavailable(output)) {
      const recovery = assistantEnvironmentRecoverySchema.safeParse(
        output?.recovery ?? { kind: 'conversation', conversationId: output?.conversationId },
      );
      if (recovery.success && (recovery.data.kind === 'conversation' || operation === 'worker')) {
        return { kind: 'assistant_default_unavailable', recovery: recovery.data, operation };
      }
    }
  }

  if (toolName === 'show_page' || toolName === 'open_page_in_tab') return { kind: 'page_preview', part: resolvedPart };
  if (taskToolNames.has(toolName)) return { kind: 'task', part: resolvedPart };
  if (toolName === 'ask_agent') return { kind: 'agent', part: resolvedPart };
  if (toolName === ASK_USER_TOOL_NAME) return { kind: 'question', part: resolvedPart };
  if (toolName === REQUEST_ENV_APPROVAL_TOOL_NAME) return { kind: 'env_approval', part: resolvedPart };
  if (isEnvironmentChangeToolName(toolName)) return { kind: 'environment_change', part: resolvedPart, tool: toolName };
  if (toolName === GENERATE_IMAGE_TOOL_NAME) return { kind: 'image', part: resolvedPart };
  return { kind: 'generic', part: resolvedPart, toolName };
}

/**
 * Resolves the display label for an integration tool (e.g. a GitHub/Slack
 * action wired through the integrations converter), or null if `toolName`
 * isn't an integration tool — callers fall back to their own TOOL_NAME_MAP
 * lookup in that case. Identical logic previously lived in both
 * ToolCallRenderer's and CompactToolCallRenderer's formattedToolName.
 */
export function resolveIntegrationToolLabel(toolName: string): string | null {
  if (!isIntegrationTool(toolName)) return null;
  const parsed = parseIntegrationToolName(toolName);
  if (!parsed) return null;
  const provider = getBuiltinProvider(parsed.providerSlug);
  const tool = provider?.tools.find(t => t.id === parsed.toolId);
  if (tool) return tool.name;
  return parsed.toolId.split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}
