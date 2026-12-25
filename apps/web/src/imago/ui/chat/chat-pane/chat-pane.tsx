'use client';

// The chat pane in the shell's chat slot: the agent chosen in its header
// (Imago unless another is), that agent's latest conversation (or the one the
// shell state names), the live turn and the composer. The shell keeps it
// mounted across every navigation; the agent, the draft and the open
// conversation live in shell state besides, so they outlast the pane too.
// Opening an object changes only the context a turn carries, never the agent
// or the conversation.

import { HeaderSpendSource } from './header-spend-source';
import { FirstBar } from '@/imago/ui/onboarding/first-bar/first-bar';
import { selectHelloPassed, useFirstConversation, useFirstRunWait, useHello } from '@/imago/ui/onboarding/first-conversation/use-first-conversation';
import { Hello, startsTour } from '@/imago/ui/onboarding/hello/hello';
import { SKIPPED_STARTERS } from '@/imago/ui/onboarding/hello/hello-content';
import { focusComposerAtEnd } from './focus-composer';
import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { useRetainedChatSelection } from '@/imago/retained-adapters/session-selection';
import { RetainedChat } from '@/imago/retained-adapters/retained-chat';
import { useChatPhase } from '@/imago/retained-adapters/imago-phase';
import { ApiError } from '@/imago/api/errors';
import { useUiState } from '@/imago/ui/store/store';
import type { UiState } from '@/imago/ui/store/state';
import { dispatch, transactions } from '@/imago/ui/store/transactions';
import { usePageTrail } from '@/imago/ui/tasks/use-tasks/use-tasks';
import { usePhone } from '../../frame/viewport/use-viewport-tier';
import { Shown } from '../../frame/pane/shown';
import { railDrive, railHref } from '../../frame/rail/rail-items';
import { chatContextFor, type Stage } from '../../frame/stage/stage';
import type { ImagoPlace } from '../../frame/stage/columns';
import { AgentPicker } from '../agent-picker/agent-picker';
import { OutOfCreditsAlert } from './out-of-credits';
import { ChipsRow } from '../chips-row/chips-row';
import { SideChatEmpty } from '../side-chat-empty/side-chat-empty';
import { ImagoHistory } from '../imago-history/imago-history';
import { DmGround } from '@/imago/ui/messages/dm-index/dm-index';
import { groundFor } from './ground';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';
import { ProviderModelSelector } from '@/imago/retained/components/ai/chat/input/ProviderModelSelector';
import { useAssistantSettingsStore } from '@/stores/useAssistantSettingsStore';
import { usePageTree } from '@/hooks/usePageTree';
import { findNodeAndParent } from '@/lib/tree/tree-utils';
import { useUIStore } from '@/imago/retained/stores/useUIStore';
import { agentFor, agentMenu } from '../chat-agents/chat-agents';
import { shownConversationId } from '../chat-plugin';
import { useAgentConversations, useDriveAgents } from '../use-chat-data/use-chat-data';
import { useChatAgent } from '../use-chat-agent/use-chat-agent';
import { renderChatPane } from './chat-pane.render';
import { ObjectMenu } from '../../components/object-menu/object-menu';
import { renderIcon } from '../../components/icon/icon.render';
import { headControlClass } from '../../frame/controls/controls-class';
import { useConversationMenu } from '../conversation-menu/conversation-menu';
import { conversationMenuLabel } from '../conversation-menu/conversation-menu-model';
import { chatColumnClass, chatHostClass } from './chat-pane-class';
import { ScopeSwitch } from '../../frame/drives/scope-switch';
import { scopeDriveOf } from '../../frame/drives/section-scope';

export type ChatPaneProps = {
  readonly stage: Stage;
  readonly placement?: ImagoPlace;
  /** The open drive's name, once the drive list has it. */
  readonly driveName?: string;
  /** Where a cited page opens when the stage names no drive. */
  readonly homeDriveId: string | null;
  /** Show sidebar, when the pane is closed and Imago leads the middle. */
  readonly leading?: ReactNode;
  /** Collapse Imago while docked, or Close Imago while it fills the middle (SPEC v3.2). */
  readonly trailing?: ReactNode;
};

const selectConversation = (state: UiState) => state.resources.chatConversationId;
const selectNew = (state: UiState) => state.resources.chatNew;
const selectLost = (state: UiState) => state.resources.chatAgentLost;
const selectView = (state: UiState) => state.resources.chatView;

/** Imago's global model, as classic's composer keeps it; an agent page fixes its own. */
function ImagoModel() {
  const provider = useAssistantSettingsStore((state) => state.currentProvider);
  const model = useAssistantSettingsStore((state) => state.currentModel);
  const setProviderSettings = useAssistantSettingsStore((state) => state.setProviderSettings);
  return (
    <RetainedSurface fill={false}>
      <ProviderModelSelector provider={provider} model={model} onChange={setProviderSettings} />
    </RetainedSurface>
  );
}

/** The drive choice where it matters to a chat: what Imago reads when nothing is open. It filters no chats. */
function LookingAt({ stage }: { readonly stage: Stage }) {
  return (
    <p className="flex min-w-0 items-center text-xs text-ink-muted">
      <span className="flex-none">Imago is looking at:</span>
      <ScopeSwitch stage={stage} driveId={scopeDriveOf(stage)} />
    </p>
  );
}

/** How the agent routes say the viewer may no longer use an agent: it is gone (404) or not theirs to view (403). */
const lostAccess = (error: unknown): boolean => error instanceof ApiError && (error.status === 403 || error.status === 404);

const NOTICES = {
  lost: (name: string) => `You no longer have access to ${name}, so Imago is answering.`,
  setup: 'Imago is still being set up. Try again in a moment.',
  elsewhere: 'A reply is still coming in another chat.',
  load: 'This chat could not load. Try again in a moment.',
  reply: 'The reply failed. Try again.',
  stop: 'The reply could not be stopped.',
} as const;

/** The open page's own name: the last step of its trail, once it is that page's. */
const objectNameOf = (stage: Stage, trail: readonly { readonly id: string; readonly title: string }[] | undefined) => {
  const last = trail?.at(-1);
  return stage.object?.kind === 'page' && last?.id === stage.object.pageId ? last.title : undefined;
};

export function ChatPane({ stage, placement, driveName, homeDriveId, leading = null, trailing = null }: ChatPaneProps) {
  const retainedSelection = useRetainedChatSelection(state => state.selection);
  const { agents, chosenAgent, agentId, agentName, error: agentsError } = useChatAgent();
  const { agents: driveAgents } = useDriveAgents(stage.driveId);
  const lost = useUiState(selectLost);
  const chatHost = useRef<HTMLDivElement>(null);
  const previousSection = useRef(stage.section);
  useEffect(() => {
    const returned = stage.section === 'chat' && previousSection.current !== 'chat';
    previousSection.current = stage.section;
    if (returned && document.querySelector('[aria-modal="true"], dialog[open]') === null) {
      focusComposerAtEnd(chatHost.current);
    }
  }, [stage.section]);
  const { conversations, error: conversationsError } = useAgentConversations(agentId);
  // The server is the judge of access: a refused agent hands the chat back to Imago.
  useEffect(() => {
    if (chosenAgent !== null && lostAccess(conversationsError)) dispatch(transactions.loseAgent, chosenAgent.id);
  }, [chosenAgent, conversationsError]);
  const chosen = useUiState(selectConversation);
  const chatNew = useUiState(selectNew);
  // In someone's first run, Imago's chat is their first conversation, wherever they come back to it
  // from; before they start one there is none, and the chat home is the Hello screen.
  const first = useFirstConversation();
  const helloPassed = useUiState(selectHelloPassed);
  const imagoChat = chosenAgent === null && retainedSelection === null;
  const firstRun = imagoChat && !helloPassed && first.state.status === 'open' ? first.state : null;
  const conversationId = shownConversationId(
    { chatConversationId: chosen, chatNew },
    firstRun !== null ? firstRun.conversationId : conversations?.[0]?.id ?? null,
  );
  const { shown: helloShown, invitation } = useHello(stage, homeDriveId);
  // The Hello screen's composer goes when the conversation opens; the conversation's takes the caret.
  // Not on a phone, where that would put the keyboard over the reply.
  const phone = usePhone();
  const fromHello = useRef(false);
  useEffect(() => { if (helloShown) fromHello.current = true; }, [helloShown]);
  const onFirstShown = useCallback(() => {
    if (fromHello.current && !phone) focusComposerAtEnd(chatHost.current);
    fromHello.current = false;
  }, [phone]);
  // Someone who looked around first, and has not talked to Imago yet.
  const looking = imagoChat && first.state.status === 'done' && conversations?.length === 0;

  const { trail } = usePageTrail(stage.object?.kind === 'page' ? stage.object.pageId : null);
  const view = useUiState(selectView);
  const { tree } = usePageTree(stage.driveId ?? undefined);
  const folderTitle = (pageId: string) => findNodeAndParent(tree, pageId)?.node.title;
  // Neither the first-run answer nor who invited them holds an empty chat back for long.
  const asking = imagoChat && (first.state.status === 'loading' || (helloShown && invitation === undefined));
  const listing = !chatNew && chosen === null && conversations === undefined && conversationsError === undefined;
  // While the list loads there may be a latest conversation still to come, unless an empty chat is what is on screen.
  const holding = useFirstRunWait(asking, conversationId === null && (helloShown || !listing));
  const resolving = helloShown ? holding : listing || (holding && !chatNew && chosen === null);
  const agentPhase = useChatPhase(retainedSelection?.conversationId ?? conversationId);
  const context = chatContextFor(stage, { drive: driveName, object: objectNameOf(stage, trail) });
  const headerAgent = retainedSelection ? {
    id: retainedSelection.agentId ?? 'retained-global-assistant',
    title: retainedSelection.agentTitle ?? (retainedSelection.agentId === null ? 'Imago' : 'Opening agent…'),
  } : chosenAgent;
  // The Messages ground: on /dm, the people you can message (IMC-4.5).
  const ground = groundFor(stage);
  const consoleDriveId = railDrive(stage, homeDriveId);
  // A side chat with an agent beside a page, before its first message: the invitation and chips (IMC-3.11).
  const sideChatEmpty = chosenAgent !== null && stage.object?.kind === 'page' && conversationId === null && !resolving;
  // The open chat's ⋯ (IMX-6.5): Rename and Delete, once there is a chat to act on.
  const openChat = conversations?.find((conversation) => conversation.id === conversationId);
  const chatActions = useConversationMenu({ agentId, activeId: conversationId });
  const chatGroups = openChat === undefined || retainedSelection ? [] : chatActions.menuFor(openChat);
  // The dialogs stay mounted while the chat they act on leaves the head (a deleted chat).
  const chatMenu = (
    <>
      {chatGroups.length === 0 ? null : (
        <ObjectMenu
          label={conversationMenuLabel}
          groups={chatGroups}
          trigger={
            <button type="button" className={headControlClass} aria-label={conversationMenuLabel} title={conversationMenuLabel}>
              {renderIcon({ name: 'more', size: 15 })}
            </button>
          }
        />
      )}
      {chatActions.dialogs}
    </>
  );
  const thread = <div ref={chatHost} hidden={view === 'history'} className={chatHostClass}><Shown when={view !== 'history'}><RetainedChat home={stage.section === 'chat'} column={chatColumnClass(context.density)} agentId={agentId} name={agentName} conversationId={conversationId} resolving={resolving} placeholder={context.placeholder} ownsCreditsAlert
    firstRun={helloShown && invitation !== undefined ? {
      begin: first.start,
      render: (slots) => <Hello {...slots} invitation={invitation} driveId={stage.driveId} driveName={driveName} onLookAround={first.finish} />,
    } : undefined}
    starters={looking ? SKIPPED_STARTERS : undefined} onStarter={startsTour}
    aboveComposer={<>{stage.section === 'chat' && !helloShown ? <LookingAt stage={stage} /> : null}<FirstBar conversationId={conversationId} agentId={agentId} onShown={onFirstShown} />{sideChatEmpty ? <SideChatEmpty agentName={agentName} /> : null}<OutOfCreditsAlert conversationId={conversationId} /><ChipsRow conversationId={conversationId} agentId={agentId} driveId={stage.driveId ?? undefined} agentName={headerAgent?.title ?? agentName} /></>} /></Shown></div>;
  return renderChatPane({
    density: context.density,
    placement,
    agentName: headerAgent?.title ?? agentName,
    leading,
    trailing,
    source: <HeaderSpendSource agentId={agentId} conversationId={conversationId} />,
    picker: (
      <AgentPicker
        agentName={headerAgent?.title ?? agentName}
        phase={agentPhase}
        imago={headerAgent === null || retainedSelection?.agentId === null}
        agents={agentMenu({ builtins: agents, driveAgents, driveName, selected: retainedSelection?.agentId === null ? null : headerAgent, folderTitle })}
        selectAgent={(value) => {
          useRetainedChatSelection.getState().select(null);
          const next = agentFor({ builtins: agents, driveAgents }, value);
          if (next !== undefined) dispatch(transactions.selectAgent, next);
        }}
        model={<ImagoModel />}
        allAgentsHref={railHref(consoleDriveId === null ? null : `/${encodeURIComponent(consoleDriveId)}/agents`, stage)}
        onNewAgent={stage.driveId === null ? null : () => useUIStore.getState().openQuickCreate(null)}
      />
    ),
    onHistory: () => dispatch(transactions.toggleChatHistory, undefined),
    historyOpen: view === 'history',
    onNewChat: () => {
      useRetainedChatSelection.getState().select(null);
      dispatch(transactions.startNewChat, undefined);
    },
    chatMenu,
    contextLabel: context.contextLabel,
    notice: agentsError !== undefined || conversationsError !== undefined ? NOTICES.load : lost ? NOTICES.lost(lost) : null,
    content: (
      <div className="flex min-h-0 flex-1 flex-col">
        {ground === 'dm' ? <DmGround /> : null}
        {view === 'history' ? <ImagoHistory agentId={agentId} activeId={retainedSelection ? null : conversationId} onDelete={chatActions.askDelete} /> : null}
        {thread}
      </div>
    ),
  });
}
