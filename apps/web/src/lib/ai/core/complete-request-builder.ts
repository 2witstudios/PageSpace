/**
 * Complete Request Builder for AI Chat
 *
 * Builds the complete AI request payload exactly as it would be sent to the LLM.
 * Used by the admin global-prompt viewer to show the exact context window.
 */

import { getBuiltinAgent } from '@pagespace/lib/agents/builtin-agents';
import { buildNonCoreToolNamesPrompt, TOOL_DISCOVERY_PROMPT } from './system-prompt';
import { filterToolsForReadOnly, isWriteTool } from './tool-filtering';
import { CORE_TOOL_NAMES } from './stub-tools';
import { buildBuiltinSkillCatalog } from './skill-catalog';
import {
  extractToolSchemas,
  type ToolDefinitionForExtraction,
  type ToolSchemaInfo,
  type JsonSchema,
} from './schema-introspection';
import { estimateSystemPromptTokens } from '@pagespace/lib/monitoring/ai-context-calculator';
import { isCodeExecutionEnabled } from '@pagespace/lib/services/sandbox/can-run-code';
import { filterToolsForPresentation } from './presentation-policy';
import { pageSpaceTools } from './ai-tools';
import { buildTimestampSystemPrompt } from './timestamp-utils';
import { buildMentionSystemPrompt } from './mention-processor';
import { buildAgentSystemPrompt, buildVolatileTurnContext } from './prompt-assembly';
import { buildLocationTurnPrompt } from './location-prompt';
import { EXECUTE_TOOL_DESCRIPTION, EXECUTE_TOOL_INPUT_JSON_SCHEMA } from '@/lib/ai/tools/execute-tool';

export interface LocationContext {
  currentPage?: {
    id: string;
    title: string;
    type: string;
    path: string;
    isTaskLinked?: boolean;
  };
  currentDrive?: {
    id: string;
    name: string;
    slug: string;
  };
  breadcrumbs?: Array<{ id: string; title: string }>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface CompleteAIRequest {
  model: string;
  system: string;
  tools: ToolDefinition[];
  messages: Array<{
    role: 'user' | 'assistant' | 'system';
    content: string;
  }>;
  experimental_context: {
    userId: string;
    timezone: string | undefined;
    aiProvider: string;
    aiModel: string;
    conversationId: string;
    locationContext?: LocationContext;
    modelCapabilities: {
      hasVision: boolean;
      hasPdfInput: boolean;
      hasTools: boolean;
      model: string;
      provider: string;
    };
    chatSource: {
      type: 'page';
    };
    enabledTools: string[] | null;
  };
}

export interface CompletePayloadResult {
  request: CompleteAIRequest;
  formattedString: string;
  tokenEstimates: {
    systemPrompt: number;
    tools: number;
    experimentalContext: number;
    volatileTurnContext: number;
    total: number;
  };
  toolsSummary: {
    allowed: string[];
    denied: string[];
  };
  nonCoreToolNames: string[];
}

interface BuildCompleteRequestConfig {
  isReadOnly?: boolean;
  contextType: 'dashboard' | 'drive' | 'page';
  locationContext?: LocationContext;
  model?: string;
  includeExampleMessage?: boolean;
}

/**
 * Build the complete AI request payload.
 */
export function buildCompleteRequest(
  config: BuildCompleteRequestConfig
): CompletePayloadResult {
  const {
    isReadOnly = false,
    contextType,
    locationContext,
    model = 'openrouter/anthropic/claude-sonnet-4',
    includeExampleMessage = true,
  } = config;

  const locationPrompt = buildLocationTurnPrompt(
    locationContext
      ? {
          currentPage: locationContext.currentPage,
          currentDrive: locationContext.currentDrive,
          breadcrumbs: locationContext.breadcrumbs?.map((b) => b.title),
        }
      : undefined
  );

  // Apply read-only filtering (same logic as a real turn)
  const allFilteredTools = filterToolsForReadOnly(filterToolsForPresentation(pageSpaceTools, { grid: null }), isReadOnly);

  // Core tools get full schemas upfront; non-core tools are accessible via execute_tool
  const coreFilteredTools = Object.fromEntries(
    Object.entries(allFilteredTools).filter(([name]) => CORE_TOOL_NAMES.has(name))
  );
  const nonCoreToolNames = Object.keys(allFilteredTools).filter(n => !CORE_TOOL_NAMES.has(n));
  const nonCoreNamesSection = buildNonCoreToolNamesPrompt(nonCoreToolNames);

  // Captured BEFORE the exposure split, like the production routes: the
  // capability sections are gated on these names, and the post-split set holds
  // only core tools plus the scaffolding.
  const allowedToolNames = Object.keys(allFilteredTools);

  // THE WHOLE POINT OF THIS VIEWER IS THAT IT SHOWS THE REAL THING, so it calls
  // the same assembly the routes call rather than describing it a second time.
  // The hand-rolled version this replaces had already drifted: it omitted the
  // assistant's exploration guidance entirely, applied the capability
  // sections with no tool gating at all, and put them in an order no route
  // used — while the page it renders is titled "the exact context window".
  //
  // Blocks this viewer genuinely cannot know are empty, and are empty for a
  // stated reason rather than by omission: it previews a surface with no
  // conversation (so no plan pointer and no agent memory), no bound agent (so
  // no custom prompt), and no drive membership loaded.
  const systemPrompt =
    contextType === 'page' && locationContext?.currentPage
      ? buildAgentSystemPrompt({
          surface: 'page',
          readOnly: isReadOnly,
          codeExecutionEnabled: isCodeExecutionEnabled(),
          allowedToolNames,
          skillCatalog: buildBuiltinSkillCatalog(allowedToolNames),
          activePlan: '',
          pageTree: '',
          drivePromptPrefix: '',
          memberDriveContextPrefix: '',
          agentMemory: '',
          toolDiscovery:
            '\n\n' + TOOL_DISCOVERY_PROMPT +
            (nonCoreNamesSection ? '\n\n' + nonCoreNamesSection : ''),
        })
      : buildAgentSystemPrompt({
          surface: 'assistant',
          readOnly: isReadOnly,
          codeExecutionEnabled: isCodeExecutionEnabled(),
          allowedToolNames,
          skillCatalog: buildBuiltinSkillCatalog(allowedToolNames),
          activePlan: '',
          pageTree: '',
          conversationType: 'page',
          conversationContextId: null,
          // The viewer has no authenticated principal to ask.
          includeAskUser: false,
          drivePromptSection: '',
          agentAwareness: '',
          nonCoreToolNames: nonCoreNamesSection,
          persona: getBuiltinAgent('imago').systemPrompt,
        });

  // Build core tool schemas
  const coreToolsForExtraction: Record<string, ToolDefinitionForExtraction> = {};
  for (const [name, tool] of Object.entries(coreFilteredTools)) {
    coreToolsForExtraction[name] = {
      description: tool.description,
      parameters: tool.inputSchema,
    };
  }
  const coreToolSchemas = extractToolSchemas(coreToolsForExtraction);

  // tool_search and execute_tool are added dynamically at runtime; represent them with static schemas
  const toolSearchJsonSchema = {
    type: 'object' as const,
    properties: {
      query: {
        type: 'string' as const,
        description: 'Either "select:name1,name2" for specific tools or a search keyword',
      },
    },
    required: ['query'],
  };
  // The schema execute_tool really sends, not a copy that can drift from it.
  const executeToolJsonSchema = EXECUTE_TOOL_INPUT_JSON_SCHEMA;

  const toolSchemas: ToolSchemaInfo[] = [
    ...coreToolSchemas,
    {
      name: 'tool_search',
      description:
        'Get full parameter schemas for any PageSpace tool before calling it. Use "select:name1,name2" for specific tools by name, or a keyword like "calendar", "agent", "task", "channel", "drive" to find all tools in that area.',
      parameters: toolSearchJsonSchema,
      tokenEstimate: estimateSystemPromptTokens(
        JSON.stringify({ name: 'tool_search', parameters: toolSearchJsonSchema })
      ),
    },
    {
      name: 'execute_tool',
      description: EXECUTE_TOOL_DESCRIPTION,
      parameters: executeToolJsonSchema,
      tokenEstimate: estimateSystemPromptTokens(
        JSON.stringify({ name: 'execute_tool', parameters: executeToolJsonSchema })
      ),
    },
  ];

  // Convert to ToolDefinition format
  const tools: ToolDefinition[] = toolSchemas.map(
    (schema: ToolSchemaInfo) => ({
      name: schema.name,
      description: schema.description,
      parameters: schema.parameters,
    })
  );

  // Tool summary: upfront tools for this mode (core filtered by read-only + tool_search + execute_tool)
  const coreAllowedNames = Object.keys(coreFilteredTools);
  const toolsSummary = {
    allowed: [...coreAllowedNames, 'tool_search', 'execute_tool'],
    denied: isReadOnly ? Array.from(CORE_TOOL_NAMES).filter(n => isWriteTool(n)) : [],
  };

  // Build experimental context matching the real chat route shape
  const experimental_context = {
    userId: '[user-id]',
    timezone: undefined as string | undefined,
    aiProvider: '[varies by chat]',
    aiModel: '[varies by chat]',
    conversationId: '[generated per conversation]',
    locationContext: locationContext || undefined,
    modelCapabilities: {
      hasVision: false,
      hasPdfInput: false,
      hasTools: true,
      model: '[varies by chat]',
      provider: '[varies by chat]',
    },
    chatSource: {
      type: 'page' as const,
    },
    enabledTools: null as string[] | null,
  };

  // Volatile per-turn context (timestamp + example mention prompt). Production
  // appends this to the LAST user message via appendTurnContextToLastUserMessage
  // so the system prefix stays cache-stable; mirror that here to keep the
  // "exactly as it would be sent" contract of this viewer.
  const volatileTurnContext = buildVolatileTurnContext({
    timestampPrompt: buildTimestampSystemPrompt(),
    locationPrompt,
    mentionPrompt: buildMentionSystemPrompt([
      { id: 'example-page-id', label: 'Example Document', type: 'page' },
    ]),
    commandPrompt: '',
  });

  // Build example messages (volatile block appended to the last user message,
  // exactly like the production routes do)
  const messages: CompleteAIRequest['messages'] = includeExampleMessage
    ? [
        {
          role: 'user' as const,
          content:
            'What documents are in this drive?' +
            (volatileTurnContext ? `\n\n${volatileTurnContext}` : ''),
        },
      ]
    : [];

  // Build the complete request object
  const request: CompleteAIRequest = {
    model,
    system: systemPrompt,
    tools,
    messages,
    experimental_context,
  };

  // Calculate token estimates
  const systemPromptTokens = estimateSystemPromptTokens(systemPrompt);
  const toolTokens = toolSchemas.reduce(
    (sum: number, t: ToolSchemaInfo) => sum + t.tokenEstimate,
    0
  );
  const contextTokens = estimateSystemPromptTokens(
    JSON.stringify(experimental_context)
  );
  const volatileTokens = estimateSystemPromptTokens(volatileTurnContext);

  const tokenEstimates = {
    systemPrompt: systemPromptTokens,
    tools: toolTokens,
    experimentalContext: contextTokens,
    volatileTurnContext: volatileTokens,
    total: systemPromptTokens + toolTokens + contextTokens + volatileTokens,
  };

  // Format as a human-readable string
  const formattedString = formatCompletePayload(
    request,
    tokenEstimates,
    isReadOnly
  );

  return {
    request,
    formattedString,
    tokenEstimates,
    toolsSummary,
    nonCoreToolNames,
  };
}

/**
 * Format the complete request as a human-readable string.
 */
function formatCompletePayload(
  request: CompleteAIRequest,
  tokenEstimates: {
    systemPrompt: number;
    tools: number;
    experimentalContext: number;
    volatileTurnContext: number;
    total: number;
  },
  isReadOnly: boolean
): string {
  const divider = '═'.repeat(70);
  const sectionDivider = '─'.repeat(70);

  const toolsJson = request.tools
    .map((tool) => JSON.stringify(tool, null, 2))
    .join('\n\n');
  const contextJson = JSON.stringify(request.experimental_context, null, 2);
  const messagesJson = JSON.stringify(request.messages, null, 2);

  const modeLabel = isReadOnly ? 'READ-ONLY' : 'FULL ACCESS';

  return `${divider}
COMPLETE AI REQUEST PAYLOAD
Model: ${request.model}
Mode: ${modeLabel}
Total Estimated Tokens: ~${tokenEstimates.total.toLocaleString()}
${divider}

─── SYSTEM PROMPT (${tokenEstimates.systemPrompt.toLocaleString()} tokens) ${sectionDivider.slice(45)}

${request.system}

─── TOOLS (${request.tools.length} available, ${tokenEstimates.tools.toLocaleString()} tokens) ${sectionDivider.slice(50)}

${toolsJson}

─── EXPERIMENTAL CONTEXT (${tokenEstimates.experimentalContext.toLocaleString()} tokens) ${sectionDivider.slice(55)}

${contextJson}

─── MESSAGE FORMAT (Example, incl. volatile turn context ~${tokenEstimates.volatileTurnContext.toLocaleString()} tokens) ${sectionDivider.slice(30)}

${messagesJson}

${divider}
END OF PAYLOAD
${divider}`;
}
