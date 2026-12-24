import React from 'react';
import { MicOff } from 'lucide-react';
import { VOICE_UNHEARD_MESSAGE_SOURCE } from '@/lib/ai/realtime/message-source';
import type { ConversationMessage } from './message-types';

/** The place in a call where the person's words could not be written down. Written by the server, never by a request. */
export const isUnheardTurn = (message: Pick<ConversationMessage, 'source'>): boolean =>
  message.source === VOICE_UNHEARD_MESSAGE_SOURCE;

export function UnheardTurnNote({ messageId }: { messageId: string }) {
  return (
    <p
      data-testid="unheard-turn"
      data-message-id={messageId}
      className="my-2 flex items-center justify-center gap-1.5 px-3 text-xs text-muted-foreground"
    >
      <MicOff className="h-3 w-3 shrink-0" aria-hidden="true" />
      What you said on this call could not be written down.
    </p>
  );
}
