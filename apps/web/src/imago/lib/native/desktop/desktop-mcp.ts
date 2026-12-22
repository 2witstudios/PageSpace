'use client';

import { useCallback, useEffect, useMemo } from 'react';
import { toast } from 'sonner';
import { create } from 'zustand';
import type { MCPToolSchema } from '@/imago/retained/lib/ai/shared/chat-types';
import { useMCPStore } from '@/imago/retained/stores/useMCPStore';
import type { MCPServerStatusInfo } from '@/imago/retained/types/mcp';

type DesktopMcpState = {
  /** Running in the desktop app, whose main process owns the servers. */
  readonly isDesktop: boolean;
  /** Servers that are running with their tools ready. */
  readonly servers: readonly string[];
  /** Every running server's tools. */
  readonly tools: readonly MCPToolSchema[];
};

const OFF: DesktopMcpState = { isDesktop: false, servers: [], tools: [] };
const NO_TOOLS: readonly MCPToolSchema[] = [];

/**
 * The desktop app's local MCP servers. Kept for the whole shell rather than per chat (classic's
 * useMCPTools), because a new conversation's first message is sent as its chat mounts: a chat
 * that loaded the tools itself would send that message without them.
 */
export const useDesktopMcpStore = create<DesktopMcpState>(() => OFF);

/** A server counts once its tools are ready too, as in classic: "running" comes slightly earlier. */
const readyServers = (statuses: Record<string, MCPServerStatusInfo>) =>
  Object.entries(statuses)
    .filter(([, status]) => status.status === 'running' && status.toolsReady === true)
    .map(([name, { startedAt }]) => ({ name, startedAt }))
    .sort((a, b) => a.name.localeCompare(b.name));

/** Keeps the store in step with the desktop app. Mounted once, in the shell; inert in a browser. */
export function DesktopMcpSync() {
  useEffect(() => {
    const mcp = window.electron?.isDesktop ? window.electron.mcp : undefined;
    if (!mcp) return;
    useDesktopMcpStore.setState({ isDesktop: true });
    let latest = 0;
    let known: string | null = null;
    let failed = false;

    const apply = async (statuses: Record<string, MCPServerStatusInfo>) => {
      // The start times too: a restart, which may bring different tools, can fit between two
      // of the app's status broadcasts (every 3 s) and leave the names unchanged.
      const ready = readyServers(statuses);
      const servers = ready.map(({ name }) => name);
      const key = JSON.stringify(ready);
      if (key === known) return;
      known = key;
      const load = ++latest;
      if (servers.length === 0) {
        useDesktopMcpStore.setState({ servers, tools: [] });
        return;
      }
      try {
        const tools = await mcp.getAvailableTools();
        if (load !== latest) return;
        failed = false;
        useDesktopMcpStore.setState({ servers, tools });
      } catch (error) {
        if (load !== latest) return;
        console.error('Failed to fetch MCP tools:', error);
        useDesktopMcpStore.setState({ servers, tools: [] });
        // The next broadcast tries again; say so once, not every 3 s.
        known = null;
        if (!failed) toast.error('Failed to load MCP tools');
        failed = true;
      }
    };

    // A change that arrives while the first read is in flight is newer than that read.
    let changed = false;
    const unsubscribe = mcp.onStatusChange((statuses) => {
      changed = true;
      void apply(statuses);
    });
    mcp.getServerStatuses().then(
      (statuses) => {
        if (!changed) void apply(statuses);
      },
      (error: unknown) => console.error('Failed to load MCP server statuses:', error),
    );
    return () => {
      latest += 1;
      changed = true;
      unsubscribe();
      useDesktopMcpStore.setState(OFF);
    };
  }, []);
  return null;
}

/** The key classic keeps a not-yet-created conversation's server choices under. */
const DRAFT_CHAT = 'global';

/** Give a conversation just created from the draft composer the servers chosen there. */
export function carryDraftMcpChoice(conversationId: string): void {
  const { perChatServerMCP, setServerEnabled } = useMCPStore.getState();
  for (const [server, enabled] of Object.entries(perChatServerMCP[DRAFT_CHAT] ?? {})) {
    setServerEnabled(conversationId, server, enabled);
  }
}

/** ChatInput's MCP section: the servers and their per-conversation switches. */
export type McpComposerProps = {
  readonly showMcp: boolean;
  readonly mcpRunningServers: number;
  readonly mcpServerNames: string[];
  readonly mcpEnabledCount: number;
  readonly mcpAllEnabled: boolean;
  readonly onMcpToggleAll: (enabled: boolean) => void;
  readonly isMcpServerEnabled: (serverName: string) => boolean;
  readonly onMcpServerToggle: (serverName: string, enabled: boolean) => void;
};

/**
 * What one conversation sends and shows of the local MCP servers. `allowed` is for the viewer's
 * own assistant only (Imago, the Global Assistant). Classic's dashboard sent the tools to any
 * agent selected there; here they are withheld, because an agent page can be written or edited
 * by someone else, and these tools run on this computer.
 */
export function useDesktopMcp(
  conversationId: string | null,
  allowed: boolean,
): { readonly tools: readonly MCPToolSchema[]; readonly composer: McpComposerProps } {
  const chatId = conversationId ?? DRAFT_CHAT;
  const { isDesktop, servers, tools: available } = useDesktopMcpStore();
  const choices = useMCPStore((state) => state.perChatServerMCP[chatId]);
  const setServer = useMCPStore((state) => state.setServerEnabled);
  const setAll = useMCPStore((state) => state.setAllServersEnabled);

  // On unless switched off for this conversation (useMCPStore's opt-out model).
  const isMcpServerEnabled = useCallback((server: string) => choices?.[server] ?? true, [choices]);
  const enabled = useMemo(() => servers.filter(isMcpServerEnabled), [servers, isMcpServerEnabled]);
  const tools = useMemo(
    () => (allowed && enabled.length > 0 ? available.filter((tool) => enabled.includes(tool.serverName)) : NO_TOOLS),
    [allowed, enabled, available],
  );
  const composer = useMemo<McpComposerProps>(
    () => ({
      showMcp: allowed && isDesktop,
      mcpRunningServers: servers.length,
      mcpServerNames: [...servers],
      mcpEnabledCount: enabled.length,
      mcpAllEnabled: servers.length > 0 && enabled.length === servers.length,
      onMcpToggleAll: (on) => setAll(chatId, on, [...servers]),
      isMcpServerEnabled,
      onMcpServerToggle: (server, on) => setServer(chatId, server, on),
    }),
    [allowed, isDesktop, servers, enabled, isMcpServerEnabled, chatId, setAll, setServer],
  );
  return { tools, composer };
}
