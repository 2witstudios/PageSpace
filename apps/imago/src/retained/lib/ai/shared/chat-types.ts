/**
 * Shared types for AI chat views (GlobalAssistantView, AiChatView)
 * These types are used across multiple chat components.
 */

export interface ProviderSettings {
  currentProvider: string;
  currentModel: string;
  isAnyProviderConfigured: boolean;
}

export interface ChatModelChoice {
  id: string;
  displayName: string;
  provider: string;
  requiresPaidPlan: boolean;
}

export interface ModelSettings extends ProviderSettings {
  chatModels: ChatModelChoice[];
  isAdmin: boolean;
  imageGenerationAvailable: boolean;
  imageGenerationModel: string | null;
}

export function modelChoiceFamily(provider: string | null | undefined) {
  switch (provider) {
    case 'ollama': return 'local';
    case 'lmstudio': return 'local-compatible';
    case 'azure_openai': return 'configured';
    default: return provider;
  }
}

export function modelChoiceValue(provider: string, model: string): string {
  return JSON.stringify([provider, model]);
}

/**
 * MCP tool schema from Electron bridge
 */
export interface MCPToolSchema {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  serverName: string;
}

/**
 * Conversation data from the API
 */
export interface ConversationData {
  id: string;
  title: string;
  preview: string;
  createdAt: Date;
  updatedAt: Date;
  messageCount: number;
  isShared: boolean;
  isOwner: boolean;
  /** The session (workspace) the thread was born into — null for a plain chat. */
  sessionId: string | null;
  lastMessage: {
    role: string;
    timestamp: Date;
  };
}

/**
 * Raw conversation data from API (before date parsing)
 */
export interface RawConversationData {
  id: string;
  title: string;
  preview: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  isShared?: boolean;
  isOwner?: boolean;
  sessionId?: string | null;
  lastMessage: {
    role: string;
    timestamp: string;
  };
}

/**
 * Location context for global assistant
 */
export interface LocationContext {
  currentPage?: {
    id: string;
    title: string;
    type: string;
    path: string;
    isTaskLinked?: boolean;
  } | null;
  currentDrive?: {
    id: string;
    name: string;
    slug: string;
  } | null;
  breadcrumbs?: string[];
}

/**
 * Agent configuration from the backend
 */
export interface AgentConfig {
  systemPrompt: string;
  enabledTools: string[];
  availableTools: Array<{ name: string; description: string }>;
  aiProvider?: string;
  aiModel?: string;
}

/**
 * Transform raw conversation data with proper date parsing
 */
export function parseConversationData(raw: RawConversationData): ConversationData {
  return {
    ...raw,
    isShared: raw.isShared ?? false,
    isOwner: raw.isOwner ?? false,
    sessionId: raw.sessionId ?? null,
    createdAt: new Date(raw.createdAt),
    updatedAt: new Date(raw.updatedAt),
    lastMessage: {
      ...raw.lastMessage,
      timestamp: new Date(raw.lastMessage.timestamp),
    },
  };
}

/**
 * Transform array of raw conversation data
 */
export function parseConversationsData(rawList: RawConversationData[]): ConversationData[] {
  return rawList.map(parseConversationData);
}
