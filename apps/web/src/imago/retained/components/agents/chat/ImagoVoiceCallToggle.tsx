'use client';

import { AudioLines } from 'lucide-react';
import { toast } from 'sonner';
import { useVoiceSession, useVoiceSessionControls } from '@/contexts/VoiceSessionContext';
import { agentTarget, isCallOnConversation } from '@/lib/ai/realtime/voice-binding';
import { describeCall, isCallLive } from '@/lib/ai/realtime/call-chrome';
import { isOnPrem } from '@/lib/deployment-mode';

/**
 * Imago's "Voice call" toggle in the composer row. Pressed = a call is live on
 * THIS conversation. Pressing starts a call on it (a call on another conversation
 * is rebound by the session) or, while live, ends it.
 *
 * A failed start leaves the session unbound, so the toggle reads unpressed; the shell's
 * CallBarElsewhere says why, on whichever screen the person is by then.
 * Hidden on-prem, where voice (an external realtime service) is not available.
 */
export function ImagoVoiceCallToggle({ agentId, conversationId }: {
  /** The agent page this conversation belongs to. */
  agentId: string;
  conversationId: string;
}) {
  const { status, error, failure, attached, target } = useVoiceSession();
  const { start, stop } = useVoiceSessionControls();
  const chrome = describeCall({ status, error, failure, attached, bound: target !== null });
  const pressed = isCallOnConversation(target, conversationId) && isCallLive(chrome.state);

  if (isOnPrem()) return null;

  const press = () => {
    if (pressed) {
      stop();
      return;
    }
    start(agentTarget(agentId, conversationId)).catch((caught: unknown) => {
      toast.error('Could not start the call', {
        description: caught instanceof Error ? caught.message : 'Try again in a moment.',
      });
    });
  };

  return (
    <button
      type="button"
      aria-label="Voice call"
      aria-pressed={pressed}
      title="Voice call"
      className={`flex h-8 w-8 items-center justify-center self-center rounded-md hover:bg-accent hover:text-foreground disabled:opacity-50 ${pressed ? 'text-primary' : 'text-muted-foreground'}`}
      onClick={press}
    >
      <AudioLines className="h-4 w-4" />
    </button>
  );
}
