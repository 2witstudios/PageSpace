'use client';

/**
 * AssistantSessionChat — the GLOBAL ASSISTANT in a session pane.
 *
 * `SessionChat`'s counterpart for a conversation with no agent page
 * (`agentPageId: null`): identical surface (`SessionChatView`), other pipeline
 * (`useAssistantSessionChat` — global channel, global endpoint, global loader;
 * see that hook's substitution table). The display name is fixed — the
 * assistant is the user's own, not a page with a title — and the vision gate
 * reads the assistant's selected model from the same settings store the send
 * path does, so the composer and the request can never disagree about which
 * model is being asked.
 */
import type { PresentationGrid } from '@pagespace/lib/client-safe';
import { useAssistantSpendDrive } from '@/hooks/useAssistantSpendDrive';
import { useSocketStore } from '@/imago/retained/stores/useSocketStore';
import { useAssistantSettingsStore } from '@/stores/useAssistantSettingsStore';
import { SessionChatView } from './SessionChat';
import { useAssistantContextRef, useAssistantSessionChat } from './useAssistantSessionChat';

export default function AssistantSessionChat({
  presentationGrid,
  conversationId,
  driveId,
  context,
  isReadOnly = false,
}: {
  /** This conversation's pane-hosting session. */
  presentationGrid?: PresentationGrid | null;
  conversationId: string;
  /** The session's own drive, when it has one — see `useAssistantSessionChat`'s doc. */
  driveId: string | null;
  context: 'page' | 'console';
  isReadOnly?: boolean;
}) {
  const chat = useAssistantSessionChat({ conversationId, driveId, presentationGrid });
  const currentModel = useAssistantSettingsStore((state) => state.currentModel);
  // Same ref the turn itself ships, so the `/` picker scopes to exactly the
  // drive `global-chat-turn` will resolve — including the case this session
  // has no drive of its own but the pathname stands in one.
  const contextRef = useAssistantContextRef(driveId);
  const spendDrive = useAssistantSpendDrive(contextRef, useSocketStore((state) => state.socket));

  return (
    <SessionChatView
      conversationId={conversationId}
      chat={chat}
      name="Global Assistant"
      visionModel={currentModel || ''}
      commandDriveId={contextRef.driveId ?? null}
      spendScope={{ ...spendDrive, isGlobal: true }}
      contextRef={contextRef}
      context={context}
      isReadOnly={isReadOnly}
    />
  );
}
