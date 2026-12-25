'use client';

import React, { useEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import type { FileUIPart } from 'ai';
import { ChatMessagesArea } from '@/imago/retained/components/ai/shared/chat/ChatMessagesArea';
import { ChatInput } from '@/imago/retained/components/ai/chat/input';
import { useEffectiveAgentChatModel } from './useEffectiveAgentChatModel';
import { hasVisionCapability } from '@/lib/ai/core/vision-models';
import { useChatAttachments } from './chat-attachments';
import { useKeepDraftOverReload, useRetainedChatDraft } from './chat-draft';
import { notePageOutdated, PAGE_OUTDATED_MESSAGE } from '@/lib/ai/shared/page-outdated';
import { ApiError } from '@/imago/api/errors';
import AssistantSessionChat from '@/imago/retained/components/agents/chat/AssistantSessionChat';
import { useRetainedChatSelection } from './session-selection';
import { usePermissions } from '@/imago/retained/hooks/usePermissions';
import SessionChat from '@/imago/retained/components/agents/chat/SessionChat';
import type { AgentInfo } from '@/types/agent';
import { RetainedSurface } from './retained-provider';
import { useImagoPageId } from '@/imago/ui/chat/use-chat-data/use-chat-data';
import { carryDraftMcpChoice, useDesktopMcp } from '@/imago/lib/native/desktop/desktop-mcp';
import { ImagoOrb } from '@/imago/ui/metal/imago-orb/imago-orb';
import { AgentOrb } from '@/imago/ui/metal/agent-orb/agent-orb';
import { AgentThread } from '@/imago/ui/metal/imago-thread';
import { HELLO_PLACEHOLDER } from '@/imago/ui/onboarding/hello/hello-content';
import { useImagoPhase } from './imago-phase';
import { useApiClient } from '@/imago/api/swr-provider';
import { createConversation } from '@/imago/ui/chat/chat-api/chat-api';
import { dispatch, transactions } from '@/imago/ui/store/transactions';
import { renderLoadingState, renderErrorState } from '@/imago/ui/frame/edge-state/edge-state.render';
import { HomeLine } from '@/imago/retained/components/ai/chat/layouts/HomeLine';
import { HomeSuggestions } from '@/components/ai/chat/layouts/HomeSuggestions';
import { useHomeSignals } from '@/imago/retained/hooks/useHomeSignals';
import { SpendStrip } from '@/imago/ui/chat/spend-strip/spend-strip';
import { useDriveSpend } from '@/imago/retained/hooks/useConversationSpend';
import { useSendGate } from '@/imago/retained/hooks/useSendGate';
import { OnboardingGate } from '@/imago/retained/components/onboarding/OnboardingGate';
import { ChatColumnProvider, composerFootClass, useChatColumnClass } from '@/imago/retained/components/ai/shared/chat/chat-column';
import { cn } from '@/lib/utils';

/** Classic's Home line and suggestions for a new, empty conversation; picking one fills the composer. */
function HomeWelcome({ imago, agentId, starters, onSelect }: { imago: boolean; agentId: string | null; starters?: readonly string[]; onSelect: (text: string) => void }) {
  const { line, signInRequired } = useHomeSignals();
  const column = useChatColumnClass();
  const welcome = <>
    {imago ? <ImagoOrb size="hero" live label="Imago" /> : agentId !== null && <AgentOrb agentId={agentId} size="hero" live />}
    <HomeLine line={line} signInRequired={signInRequired} />
    <HomeSuggestions suggestions={starters ?? line.suggestions} onSelect={onSelect} />
  </>;
  return <div data-keyboard-thread="" className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-auto px-4">
    {column === '' ? welcome : <div className={cn('flex flex-col items-center', column)}>{welcome}</div>}
  </div>;
}

/**
 * What could not be done: a send, whose words are back in the composer, or only setting which credits pay. Or neither can
 * be until the page is reloaded (`outdated`); the words are back then too, and still there after it.
 */
export type StartFailure = 'send' | 'source' | 'outdated';

const failureOf = (error: unknown, otherwise: StartFailure): StartFailure =>
  error instanceof ApiError && notePageOutdated(error.status) ? 'outdated' : otherwise;

/** What a new person's Hello screen is given to draw around: this chat's composer, and what became of the last send. */
export type FirstRunSlots = {
  readonly composer: React.ReactNode;
  readonly writing: boolean;
  readonly failed: StartFailure | null;
  readonly onRetry: () => void;
  readonly onDraft: (text: string) => void;
};

/** A new person's first run: the Hello screen, and recording the conversation before anything is sent to it. */
export type FirstRun = {
  readonly render: (slots: FirstRunSlots) => React.ReactNode;
  /** The conversation to use, which is another one when they had already started elsewhere; null to send as usual. */
  readonly begin: (conversationId: string, firstRequest: string) => Promise<string | null>;
};

type RetainedChatProps = {
  agentId: string | null; name: string; conversationId: string | null; resolving: boolean;
  /** Imago's chat home (section 'chat'): a new, empty conversation greets the user with the Home line. */
  home?: boolean;
  /** Shown in place of the chat home for a new person. */
  firstRun?: FirstRun;
  /** Suggestions for the chat home in place of the Home line's own. */
  starters?: readonly string[];
  /** Takes a suggestion that does something other than fill the composer; true when it did. */
  onStarter?: (text: string) => boolean;
  /** The composer's invitation for what Imago answers about (chatContextFor): "Ask about this page…". */
  placeholder?: string;
  /** Imago's spend strip, directly above the composer (IMC-2.4). */
  aboveComposer?: React.ReactNode;
  /** The host renders its own out-of-credits alert in aboveComposer, so the built-in banner steps aside for that cause (IMC-10.10). */
  ownsCreditsAlert?: boolean;
  /**
   * The reading column the chat's content is centred in, when the chat fills a wider pane
   * (Imago's full-screen chat). The scroller itself spans the pane, so its scrollbar is at the
   * pane's edge and the gutters scroll the thread. Omitted wherever the chat already fits.
   */
  column?: string;
} & (
  | { isolated?: false; onConversationCreated?: never }
  // The agent page has its own selection and adopts new conversations without remounting this host.
  | { isolated: true; onConversationCreated: (id: string) => void }
);

/**
 * One chat host for Imago and any agent page. The agent's orb stands in for the spinner, and
 * Imago's own chat is marked so the orb listens while the viewer types to it.
 */
export function RetainedChat(props: RetainedChatProps) {
  // The agent and conversation actually shown: a shared selection overrides the props, as in the host.
  const sharedSelection = useRetainedChatSelection(state => state.selection);
  const selection = props.isolated ? null : sharedSelection;
  const shownAgentId = selection ? selection.agentId : props.agentId;
  const imagoPageId = useImagoPageId();
  const imago = imagoPageId !== null && shownAgentId === imagoPageId;
  useImagoPhase(imago ? (selection?.conversationId ?? props.conversationId) : null);
  return <AgentThread value={shownAgentId}>
    <ChatColumnProvider value={props.column ?? ''}>
      <div className="contents" {...(imago ? { 'data-imago-chat': '' } : {})}><RetainedChatHost {...props} imago={imago} /></div>
    </ChatColumnProvider>
  </AgentThread>;
}

function RetainedChatHost({ agentId, name, conversationId, resolving, placeholder, aboveComposer, ownsCreditsAlert, home, firstRun, starters, onStarter, isolated, onConversationCreated, imago, column = '' }: RetainedChatProps & { imago: boolean }) {
  const sharedSelection = useRetainedChatSelection(state => state.selection);
  const selection = isolated ? null : sharedSelection;
  const selectedAgentId = selection ? selection.agentId : agentId;
  const { permissions } = usePermissions(selectedAgentId);
  const client = useApiClient();
  const { data: page, error, mutate } = useSWR<AgentInfo>(selectedAgentId ? `/api/pages/${encodeURIComponent(selectedAgentId)}` : null);
  const visionModel = useEffectiveAgentChatModel(selectedAgentId, page?.aiModel);
  const { composer: mcpComposer } = useDesktopMcp(null, imago);
  const creating = useRef(false);
  // A conversation made for a first run that then failed to start: the next try uses it, not another.
  const unstarted = useRef<{ readonly agentId: string; readonly id: string } | null>(null);
  const [failure, setFailure] = useState<StartFailure | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [firstSend, setFirstSend] = useState<{
    id: string; conversationId: string; text: string; files: FileUIPart[]; attachmentIds: string[];
  } | null>(null);
  const [input, setInput] = useRetainedChatDraft();
  useKeepDraftOverReload(agentId);
  const { attachments, addFiles, removeFile, getFilesForSend } = useChatAttachments();
  // JOURNEYS-2: the first send in a drive waits for the drive's spend preview to RESOLVE.
  // undefined = no drive context (never gated); false = still pending or failed (gated).
  const firstSendDrivePreview = useDriveSpend(page?.driveId ?? null);
  const firstSendPreviewResolved: boolean | undefined = page?.driveId
    ? firstSendDrivePreview.spend !== null
    : undefined;
  const sendGate = useSendGate(page?.driveId ? `${selectedAgentId}:${page.driveId}` : null, firstSendDrivePreview);
  const restoreDraft = (text: string) => setInput(current => current === '' ? text : current);
  const adoptConversation = onConversationCreated ?? (id => dispatch(transactions.openConversation, id));
  const latest = useRef(agentId);
  latest.current = agentId;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const selectionChanged = () => latest.current !== agentId || (isolated
    ? !mounted.current
    : useRetainedChatSelection.getState().selection !== null);
  const chooseDraftSource = async (walletId: string): Promise<void> => {
    if (creating.current || !agentId || !page || permissions?.canEdit !== true) throw new Error('This conversation cannot be started right now.');
    creating.current = true;
    setPreparing(true);
    setFailure(null);
    try {
      // The server validates the selected source before writing it on the new row. No message is sent here.
      const id = await createConversation(client, agentId, walletId);
      if (imago) carryDraftMcpChoice(id);
      const begun = firstRun ? await firstRun.begin(id, '') : null;
      if (selectionChanged()) throw new Error('The selected chat changed. Choose the source again.');
      adoptConversation(begun ?? id);
    } catch (error) {
      setFailure(failureOf(error, 'source'));
      throw error;
    } finally {
      creating.current = false;
      setPreparing(false);
    }
  };
  const prepareFirstSend = async () => {
    const text = input;
    const files = getFilesForSend();
    if (creating.current || !agentId || !page || permissions?.canEdit !== true || (!text.trim() && !files.length)) return;
    // JOURNEYS-2: unresolved source preview → no conversation, no charge. The strip above
    // the composer shows the loading/retry state, and the composer holds a send made during a re-check.
    if (page.driveId && firstSendPreviewResolved === false) return;
    creating.current = true;
    setPreparing(true);
    setFailure(null);
    const attachmentIds = attachments.filter(item => !item.processing && item.dataUrl).map(item => item.id);
    setInput('');
    try {
      // Only the next try of the same first run may use it: any other send is a conversation of its own.
      const kept = firstRun && unstarted.current?.agentId === agentId ? unstarted.current.id : null;
      unstarted.current = null;
      const id = kept ?? await createConversation(client, agentId);
      if (imago) carryDraftMcpChoice(id);
      if (firstRun) {
        unstarted.current = { agentId, id };
        const begun = await firstRun.begin(id, text);
        unstarted.current = null;
        if (begun !== null && begun !== id) {
          // Already under way in another tab: go there with the words, and leave sending them to the person.
          restoreDraft(text);
          if (!selectionChanged()) adoptConversation(begun);
          return;
        }
      }
      if (selectionChanged()) {
        restoreDraft(text);
        return;
      }
      setFirstSend({ id, conversationId: id, text, files, attachmentIds });
      adoptConversation(id);
    } catch (error) {
      restoreDraft(text);
      setFailure(failureOf(error, 'send'));
    } finally {
      creating.current = false;
      setPreparing(false);
    }
  };
  if (error) return renderErrorState({ title: 'Could not open this chat', retry: () => { void mutate(); } });
  if (selection?.agentId === null) return <RetainedSurface><AssistantSessionChat
    conversationId={selection.conversationId} driveId={selection.driveId} context="page" isReadOnly={selection.isReadOnly} /></RetainedSurface>;
  const shownId = selection?.conversationId ?? conversationId;
  if (!page || (resolving && !selection && !shownId)) return renderLoadingState('Opening chat…');
  if (!shownId) {
    const composer = <div data-clears-home-indicator="" className={cn('space-y-1.5 px-3 pt-2', composerFootClass, !firstRun && column)}>{aboveComposer}<SpendStrip conversationId={null} driveId={page.driveId} hasMessages={false} onChooseDraftSource={permissions?.canEdit === true && !preparing ? chooseDraftSource : undefined} /><ChatInput value={input}
      onChange={setInput} onSend={() => void prepareFirstSend()}
      disabled={preparing || permissions?.canEdit !== true}
      {...sendGate} sendTarget={selectedAgentId ?? undefined} isStreaming={false} onStop={() => undefined} hideModelSelector variant="sidebar" showMention
      placeholder={firstRun ? HELLO_PLACEHOLDER : placeholder ?? `Message ${name}...`} inputLabel={`Message ${name}`} hasVision={hasVisionCapability(visionModel)}
      attachments={attachments} onAddFiles={addFiles} onRemoveFile={removeFile} driveId={page.driveId} crossDrive commandDriveId={page.driveId} {...mcpComposer} /></div>;
    if (firstRun) return <RetainedSurface><div className="@container flex h-full min-w-0 min-h-0 flex-col">{firstRun.render({
      composer, writing: input !== '', failed: failure, onRetry: () => void prepareFirstSend(), onDraft: setInput,
    })}</div></RetainedSurface>;
    return <RetainedSurface><div className="@container flex h-full min-w-0 min-h-0 flex-col">
      <div className="min-h-0 min-w-0 flex-1 overflow-hidden flex flex-col">{home
        ? <HomeWelcome imago={imago} agentId={selectedAgentId} starters={starters} onSelect={text => { if (!onStarter?.(text)) setInput(text); }} />
        : <ChatMessagesArea messages={[]} isLoading={false} isStreaming={false} />}</div>
      {home && <OnboardingGate />}
      {failure !== null && <p role="alert" className={cn('px-2 text-sm text-destructive', column)}>{failure === 'outdated' ? PAGE_OUTDATED_MESSAGE : 'Could not open this chat. Try sending again.'}</p>}
      {composer}
    </div></RetainedSurface>;
  }
  return <RetainedSurface><SessionChat agent={{ ...page, id: selectedAgentId ?? page.id, title: selection ? page.title : name, driveName: '' }} conversationId={shownId}
    initialSend={!selection && firstSend?.conversationId === shownId ? firstSend : undefined}
    onInitialSend={dispatched => {
      if (firstSend) {
        if (dispatched) firstSend.attachmentIds.forEach(removeFile);
        else restoreDraft(firstSend.text);
      }
      setFirstSend(null);
    }} onInitialRefused={restoreDraft} context="page" isReadOnly={selection?.isReadOnly || permissions?.canEdit !== true}
    imagoComposer={{ placeholder: placeholder ?? `Message ${name}...`, aboveComposer, ownsCreditsAlert }} /></RetainedSurface>;
}
