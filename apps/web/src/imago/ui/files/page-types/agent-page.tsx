'use client';

import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from '@/imago/routing/navigation';
import { AlarmClock, ArrowUpRight, Bot, Cable, History, KeyRound, MessageSquare, Moon, Plus, Settings, Shield, Wrench, type LucideIcon } from 'lucide-react';
import { toast } from 'sonner';
import Link from '@/imago/retained-adapters/link';
import { RetainedChat } from '@/imago/retained-adapters/retained-chat';
import { IsolatedChatComposer } from '@/imago/retained-adapters/chat-draft';
import type { AgentSettingsCategory, AgentSettingsMenuItem } from '@/components/ai/page-agents/AgentSettingsMenu';
import { AgentSettings } from '@/imago/retained-adapters/agent-settings';
import PageAgentHistoryTab from '@/components/ai/page-agents/PageAgentHistoryTab';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { buildAgentSelectionUrl } from '@/lib/agents/agent-selection';
import { useAgentConversations, useImagoAgents } from '@/imago/ui/chat/use-chat-data/use-chat-data';
import { imagoPageIdOf } from '@/imago/ui/chat/chat-agents/chat-agents';
import { ToolbarStrip } from '@/imago/ui/frame/toolbar-strip/toolbar-strip';
import { SettingsSubnav } from '@/imago/ui/files/settings-subnav/settings-subnav';
import { conversationRoom } from '@pagespace/lib/realtime/rooms';
import type { AccessRevokedPayload } from '@pagespace/lib/realtime/kick-client';
import { useSocketEvent } from '@/imago/realtime/realtime-provider';
import { useScrollToMessage } from '@/hooks/useScrollToMessage';
import { usePhone } from '@/imago/ui/frame/viewport/use-viewport-tier';
import type { PageTypeProps } from './shared';
import { ChipsRow } from '@/imago/ui/chat/chips-row/chips-row';

/** The three faces of an agent page's middle (C-Files-AiChat): the Agent views tabs. */
export type AgentView = 'chat' | 'history' | 'settings';

const AGENT_VIEWS: readonly AgentView[] = ['chat', 'history', 'settings'];
const TAB_PARAM = 'tab';
/** A notification's deep link into one conversation, and the message in it (SLP-2.1). */
const CONVERSATION_PARAM = 'conversationId';
const MESSAGE_PARAM = 'messageId';

/** The view a `?tab=` value names; anything else (or none) is the Chat tab. */
export const agentViewFrom = (value: string | null): AgentView => AGENT_VIEWS.find((view) => view === value) ?? 'chat';

/** The category the Settings tab opens on when the address names none. */
const DEFAULT_CATEGORY: AgentSettingsCategory = 'behavior';
const CATEGORY_PARAM = 'category';

/**
 * The seven category rows of the Settings tab, with the board's copy (Scheduled: SLP-1.4; Dreams: SLP-3.4). The settings sub-nav lists
 * them and the selected one's form draws beside it (IMC-3.12).
 */
const AGENT_SETTINGS_ITEMS: readonly AgentSettingsMenuItem[] = [
  { key: 'behavior', title: 'Behavior', description: 'Model, instructions, identity, workspace context', icon: Bot },
  { key: 'access', title: 'Access', description: 'Drive membership and reachable drives', icon: Shield },
  { key: 'tools', title: 'Tools', description: 'Sandbox, default tools, skills, exposure', icon: Wrench },
  { key: 'integrations', title: 'Integrations', description: 'Integration tools and webhooks', icon: Cable },
  { key: 'accounts', title: 'Accounts', description: 'API keys it can use unseen', icon: KeyRound },
  { key: 'scheduled', title: 'Scheduled', description: 'Wakeups and watches it set for you', icon: AlarmClock },
  { key: 'dreams', title: 'Dreams', description: 'Nightly memory tidy-up and dream journal', icon: Moon },
];

const ASSISTANT_SETTING_LABELS: Partial<Record<AgentSettingsCategory, Partial<Pick<AgentSettingsMenuItem, 'title' | 'description'>>>> = {
  behavior: { title: 'Preferences', description: 'Assistant preferences and default models' },
  tools: { title: 'Environments', description: 'Default, cloud and local environments' },
  accounts: { description: 'Credentials available to Imago' },
};

const ASSISTANT_SETTINGS_ITEMS = AGENT_SETTINGS_ITEMS
  .filter(({ key }) => key !== 'access')
  .map((item) => ({ ...item, ...ASSISTANT_SETTING_LABELS[item.key] }));

export const agentSettingsItems = (isAssistant = false): readonly AgentSettingsMenuItem[] =>
  isAssistant ? ASSISTANT_SETTINGS_ITEMS : AGENT_SETTINGS_ITEMS;

/** The settings category a `?category=` value names; anything else (or none) is Behavior. */
export const agentCategoryFrom = (value: string | null, isAssistant = false): AgentSettingsCategory =>
  agentSettingsItems(isAssistant).find((item) => item.key === value)?.key ?? DEFAULT_CATEGORY;

/** A failed change to a conversation says so; the list stays as the server has it. */
const reportFailure = (error: unknown): void => {
  toast.error(error instanceof Error ? error.message : 'Something went wrong');
};

const tabClass = (on: boolean): string =>
  `flex h-segment min-w-0 cursor-pointer items-center gap-2 rounded-md border-0 px-3 text-xs phone:h-phone-tap ${on ? 'bg-background font-medium text-ink shadow-1' : 'bg-transparent text-ink-muted'}`;

/**
 * The 44px Agent views strip: Chat / History / settings tabs, Open in Agents, and a new conversation.
 * A phone's strip has no room for the agent's name (the head above says it), the tabs'
 * icons or the link's words. The settings tab and the link keep their full accessible names.
 */
function AgentViewsStrip({
  title,
  driveId,
  pageId,
  view,
  onSelect,
  onNewConversation,
}: {
  readonly title: string;
  readonly driveId: string;
  readonly pageId: string;
  readonly view: AgentView;
  readonly onSelect: (view: AgentView) => void;
  readonly onNewConversation: () => void;
}) {
  const phone = usePhone();
  const tabs: readonly { readonly view: AgentView; readonly label: string; readonly Icon: LucideIcon }[] = [
    { view: 'chat', label: 'Chat', Icon: MessageSquare },
    { view: 'history', label: 'History', Icon: History },
    { view: 'settings', label: phone ? 'Settings' : `${title} settings`, Icon: Settings },
  ];
  return (
    <ToolbarStrip label="Agent views">
      <div role="tablist" aria-label="Agent" className="flex min-w-0 rounded-lg bg-fill p-px">
        {tabs.map(({ view: tab, label, Icon }) => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={view === tab}
            aria-label={phone && tab === 'settings' ? `${title} settings` : undefined}
            data-tour={tab === 'settings' ? 'agent-settings' : undefined}
            className={tabClass(view === tab)}
            onClick={() => onSelect(tab)}
          >
            {!phone && <Icon className="h-4 w-4 flex-none" aria-hidden="true" />}
            <span className="truncate">{label}</span>
          </button>
        ))}
      </div>
      <div className="flex-1" />
      <Link
        href={buildAgentSelectionUrl({ driveId, agentId: pageId })}
        aria-label={phone ? 'Open in Agents' : undefined}
        className={
          phone
            ? 'flex size-phone-tap flex-none items-center justify-center rounded-md text-ink-muted'
            : 'flex h-segment flex-none items-center gap-2 rounded-md px-3 text-xs text-ink-muted'
        }
      >
        {phone ? <ArrowUpRight className="h-4 w-4" aria-hidden="true" /> : 'Open in Agents'}
      </Link>
      <button
        type="button"
        aria-label="Start a new conversation"
        title="Start a new conversation"
        onClick={onNewConversation}
        className="flex h-segment w-segment flex-none items-center justify-center rounded-md border-0 bg-transparent text-ink-muted phone:size-phone-tap"
      >
        <Plus className="h-4 w-4" aria-hidden="true" />
      </button>
    </ToolbarStrip>
  );
}

/** The History tab: the agent's conversations, their Shared switch and delete, over the classic list. */
function AgentHistory({
  pageId,
  canShare,
  currentConversationId,
  onOpen,
  onDeleted,
}: {
  readonly pageId: string;
  /** False on the person's own Imago page: nobody else can open it, so sharing there has nothing to do. */
  readonly canShare: boolean;
  readonly currentConversationId: string | null;
  readonly onOpen: (conversationId: string) => void;
  readonly onDeleted: (conversationId: string) => void;
}) {
  const { conversations, revalidate, isLoading } = useAgentConversations(pageId);

  const toggleShare = useCallback(
    async (conversationId: string, isShared: boolean) => {
      const response = await fetchWithAuth(`/api/ai/page-agents/${pageId}/conversations/${conversationId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isShared }),
      });
      if (!response.ok) throw new Error('Failed to update conversation sharing');
      await revalidate();
    },
    [pageId, revalidate],
  );

  const remove = useCallback(
    async (conversationId: string) => {
      const response = await fetchWithAuth(`/api/ai/page-agents/${pageId}/conversations/${conversationId}`, { method: 'DELETE' });
      if (!response.ok) throw new Error('Failed to delete conversation');
      await revalidate();
      onDeleted(conversationId);
    },
    [pageId, revalidate, onDeleted],
  );

  return (
    <div className="min-h-0 flex-1 overflow-hidden">
      <PageAgentHistoryTab
        conversations={[...(conversations ?? [])]}
        currentConversationId={currentConversationId}
        onSelectConversation={onOpen}
        onDeleteConversation={(conversationId) => void remove(conversationId).catch(reportFailure)}
        onToggleShare={canShare ? (conversationId, isShared) => void toggleShare(conversationId, isShared).catch(reportFailure) : undefined}
        isLoading={isLoading}
      />
    </div>
  );
}

/**
 * An agent page in the v3 middle (C-Files-AiChat): the Agent views strip, then the Chat, History
 * or Settings view. The tab lives in `?tab=` so a reload or a shared link keeps it. The middle chat
 * is isolated from the Imago column's agent (IMC-3.11). The Settings view is the settings sub-nav
 * (IMC-3.12) with its category in `?category=`.
 */
export function AgentPage({ page, driveId, pageId }: PageTypeProps) {
  const builtin = useImagoAgents();
  const isAssistant = imagoPageIdOf(builtin.agents) === pageId;
  const [view, setViewState] = useState<AgentView>('chat');
  const [category, setCategoryState] = useState<AgentSettingsCategory>(DEFAULT_CATEGORY);
  const settingsItems = agentSettingsItems(isAssistant);
  const activeCategory = agentCategoryFrom(category, isAssistant);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [chatKey, setChatKey] = useState(0);
  const [linkedMessageId, setLinkedMessageId] = useState<string | null>(null);

  // A notification deep link (SLP-2.1: `?conversationId=&messageId=`, from the bell for an
  // agent's own message) opens that conversation on the Chat tab and scrolls to the message. Read
  // reactively, so a link to this same agent works while the page is already open; the params are
  // dropped once taken so a reload or a later History pick is not pulled back to them.
  const searchParams = useSearchParams();
  const linkedConversationId = searchParams?.get(CONVERSATION_PARAM) ?? null;
  const linkedMessageParam = searchParams?.get(MESSAGE_PARAM) ?? null;
  useEffect(() => {
    if (!linkedConversationId) return;
    setConversationId(linkedConversationId);
    setChatKey((key) => key + 1);
    setViewState('chat');
    setLinkedMessageId(linkedMessageParam);
    const url = new URL(window.location.href);
    url.searchParams.delete(CONVERSATION_PARAM);
    url.searchParams.delete(MESSAGE_PARAM);
    url.searchParams.set(TAB_PARAM, 'chat');
    window.history.replaceState(window.history.state, '', url);
  }, [linkedConversationId, linkedMessageParam]);
  const clearLinkedMessage = useCallback(() => setLinkedMessageId(null), []);
  useScrollToMessage(linkedMessageId, clearLinkedMessage);

  // Read the tab once the page is on the client: the server has no address bar to read from.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.get(CONVERSATION_PARAM)) setViewState(agentViewFrom(params.get(TAB_PARAM)));
    setCategoryState(agentCategoryFrom(params.get(CATEGORY_PARAM)));
  }, []);

  const select = useCallback((next: AgentView) => {
    setViewState(next);
    const url = new URL(window.location.href);
    url.searchParams.set(TAB_PARAM, next);
    window.history.replaceState(window.history.state, '', url);
  }, []);

  const selectCategory = useCallback((next: AgentSettingsCategory) => {
    setCategoryState(next);
    const url = new URL(window.location.href);
    url.searchParams.set(CATEGORY_PARAM, next);
    window.history.replaceState(window.history.state, '', url);
  }, []);

  const startNewConversation = useCallback(() => {
    setConversationId(null);
    setChatKey((key) => key + 1);
    select('chat');
  }, [select]);

  const openConversation = useCallback(
    (id: string) => {
      setConversationId(id);
      setChatKey((key) => key + 1);
      select('chat');
    },
    [select],
  );

  // The shell says so and clears its messages; the page stops showing it.
  useSocketEvent('access_revoked', (payload: Partial<AccessRevokedPayload> | null) => {
    if (conversationId === null || payload?.reason !== 'conversation_unshared') return;
    if (payload.room !== conversationRoom(conversationId)) return;
    setConversationId(null);
    setChatKey((key) => key + 1);
  });

  const deleted = useCallback((id: string) => {
    setConversationId((current) => (current === id ? null : current));
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <AgentViewsStrip
        title={page.title}
        driveId={driveId}
        pageId={pageId}
        view={view}
        onSelect={select}
        onNewConversation={startNewConversation}
      />
      <IsolatedChatComposer key={chatKey}>
        {view === 'chat' && (
          <div className="flex min-h-0 flex-1 flex-col">
            <RetainedChat agentId={pageId} name={page.title} conversationId={conversationId} resolving={false} isolated onConversationCreated={setConversationId} aboveComposer={<ChipsRow conversationId={conversationId} agentId={pageId} driveId={driveId} agentName={page.title} />} />
          </div>
        )}
      </IsolatedChatComposer>
      {view === 'history' && (
        <AgentHistory pageId={pageId} canShare={!isAssistant} currentConversationId={conversationId} onOpen={openConversation} onDeleted={deleted} />
      )}
      {view === 'settings' && builtin.agents === undefined && (
        <p className="p-4 text-sm text-ink-muted" role="status">
          {builtin.error ? 'Could not load agent settings. Try reloading the page.' : 'Loading agent settings…'}
        </p>
      )}
      {view === 'settings' && builtin.agents !== undefined && (
        <SettingsSubnav
          navLabel="Agent settings"
          heading="Settings"
          items={settingsItems}
          selected={activeCategory}
          onSelect={selectCategory}
          linked={searchParams?.has(CATEGORY_PARAM) === true}
        >
          <AgentSettings
            pageId={pageId}
            driveId={driveId}
            category={activeCategory}
            isAssistant={isAssistant}
            categoryTitle={settingsItems.find((item) => item.key === activeCategory)?.title ?? ''}
            onOpenConversation={openConversation}
          />
        </SettingsSubnav>
      )}
    </div>
  );
}
