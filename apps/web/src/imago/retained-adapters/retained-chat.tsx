'use client';

import React, { useEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import type { FileUIPart } from 'ai';
import { ChatMessagesArea } from '@/imago/retained/components/ai/shared/chat/ChatMessagesArea';
import { ChatInput } from '@/imago/retained/components/ai/chat/input';
import { useEffectiveAgentChatModel } from './useEffectiveAgentChatModel';
import { hasVisionCapability } from '@/imago/retained/lib/ai/core/vision-models';
import { useChatAttachments } from './chat-attachments';
import { useRetainedChatDraft } from './chat-draft';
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
import { OnboardingGate } from '@/imago/retained/components/onboarding/OnboardingGate';
import { ChatColumnProvider, composerFootClass, useChatColumnClass } from '@/imago/retained/components/ai/shared/chat/chat-column';
import { cn } from '@/lib/utils';

/** Classic's Home line and suggestions for a new, empty conversation; picking one fills the composer. */
function HomeWelcome({ imago, agentId, onSelect }: { imago: boolean; agentId: string | null; onSelect: (text: string) => void }) {
  const { line, signInRequired } = useHomeSignals();
  const column = useChatColumnClass();
  const welcome = <>
    {imago ? <ImagoOrb size="hero" live label="Imago" /> : agentId !== null && <AgentOrb agentId={agentId} size="hero" live />}
    <HomeLine line={line} signInRequired={signInRequired} />
    <HomeSuggestions suggestions={line.suggestions} onSelect={onSelect} />
  </>;
  return <div data-keyboard-thread="" className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-auto px-4">
    {column === '' ? welcome : <div className={cn('flex flex-col items-center', column)}>{welcome}</div>}
  </div>;
}

type RetainedChatProps = {
  agentId: string | null; name: string; conversationId: string | null; resolving: boolean;
  /** Imago's chat home (section 'chat'): a new, empty conversation greets the user with the Home line. */
  home?: boolean;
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

function RetainedChatHost({ agentId, name, conversationId, resolving, placeholder, aboveComposer, ownsCreditsAlert, home, isolated, onConversationCreated, imago, column = '' }: RetainedChatProps & { imago: boolean }) {
  const sharedSelection = useRetainedChatSelection(state => state.selection);
  const selection = isolated ? null : sharedSelection;
  const selectedAgentId = selection ? selection.agentId : agentId;
  const { permissions } = usePermissions(selectedAgentId);
  const client = useApiClient();
  const { data: page, error, mutate } = useSWR<AgentInfo>(selectedAgentId ? `/api/pages/${encodeURIComponent(selectedAgentId)}` : null);
  const visionModel = useEffectiveAgentChatModel(selectedAgentId, page?.aiModel);
  const { composer: mcpComposer } = useDesktopMcp(null, imago);
  const creating = useRef(false);
  const [creationError, setCreationError] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [firstSend, setFirstSend] = useState<{
    id: string; conversationId: string; text: string; files: FileUIPart[]; attachmentIds: string[];
  } | null>(null);
  const [input, setInput] = useRetainedChatDraft();
  const { attachments, addFiles, removeFile, getFilesForSend } = useChatAttachments();
  // JOURNEYS-2: the first send in a drive waits for the drive's spend preview to RESOLVE.
  // undefined = no drive context (never gated); false = still pending or failed (gated).
  const firstSendDrivePreview = useDriveSpend(page?.driveId ?? null);
  const firstSendPreviewResolved: boolean | undefined = page?.driveId
    ? firstSendDrivePreview.spend !== null
    : undefined;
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
    setCreationError(false);
    try {
      // The server validates the selected source before writing it on the new row. No message is sent here.
      const id = await createConversation(client, agentId, walletId);
      if (imago) carryDraftMcpChoice(id);
      if (selectionChanged()) throw new Error('The selected chat changed. Choose the source again.');
      adoptConversation(id);
    } catch (error) {
      setCreationError(true);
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
    // the composer shows the loading/retry state; the send resumes once it resolves.
    if (page.driveId && firstSendPreviewResolved === false) return;
    creating.current = true;
    setPreparing(true);
    setCreationError(false);
    const attachmentIds = attachments.filter(item => !item.processing && item.dataUrl).map(item => item.id);
    setInput('');
    try {
      const id = await createConversation(client, agentId);
      if (imago) carryDraftMcpChoice(id);
      if (selectionChanged()) {
        restoreDraft(text);
        return;
      }
      setFirstSend({ id, conversationId: id, text, files, attachmentIds });
      adoptConversation(id);
    } catch {
      restoreDraft(text);
      setCreationError(true);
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
  if (!shownId) return <RetainedSurface><div className="@container flex h-full min-w-0 min-h-0 flex-col">
    <div className="min-h-0 min-w-0 flex-1 overflow-hidden flex flex-col">{home
      ? <HomeWelcome imago={imago} agentId={selectedAgentId} onSelect={setInput} />
      : <ChatMessagesArea messages={[]} isLoading={false} isStreaming={false} />}</div>
    {home && <OnboardingGate />}
    {creationError && <p role="alert" className={cn('px-2 text-sm text-destructive', column)}>Could not open this chat. Try sending again.</p>}
    <div data-clears-home-indicator="" className={cn('space-y-1.5 px-3 pt-2', composerFootClass, column)}>{aboveComposer}<SpendStrip conversationId={null} driveId={page.driveId} hasMessages={false} onChooseDraftSource={permissions?.canEdit === true && !preparing ? chooseDraftSource : undefined} /><ChatInput value={input}
      onChange={setInput} onSend={() => void prepareFirstSend()}
      disabled={preparing || permissions?.canEdit !== true}
      sendDisabled={firstSendPreviewResolved === false} isStreaming={false} onStop={() => undefined} hideModelSelector variant="sidebar" showMention
      placeholder={placeholder ?? `Message ${name}...`} inputLabel={`Message ${name}`} hasVision={hasVisionCapability(visionModel)}
      attachments={attachments} onAddFiles={addFiles} onRemoveFile={removeFile} driveId={page.driveId} crossDrive commandDriveId={page.driveId} {...mcpComposer} /></div>
  </div></RetainedSurface>;
  return <RetainedSurface><SessionChat agent={{ ...page, id: selectedAgentId ?? page.id, title: selection ? page.title : name, driveName: '' }} conversationId={shownId}
    initialSend={!selection && firstSend?.conversationId === shownId ? firstSend : undefined}
    onInitialSend={dispatched => {
      if (firstSend) {
        if (dispatched) firstSend.attachmentIds.forEach(removeFile);
        else restoreDraft(firstSend.text);
      }
      setFirstSend(null);
    }} context="page" isReadOnly={selection?.isReadOnly || permissions?.canEdit !== true}
    imagoComposer={{ placeholder: placeholder ?? `Message ${name}...`, aboveComposer, ownsCreditsAlert }} /></RetainedSurface>;
}
