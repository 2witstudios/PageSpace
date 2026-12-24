'use client';

import { useEffect, useId, useLayoutEffect } from 'react';
import { toast } from 'sonner';
import { create } from 'zustand';
import { imagoConversationPath } from '@pagespace/lib/imago/imago-routes';
import { VoiceCallBar } from '@/components/ai/voice/realtime/VoiceCallBar';
import { useVoiceSession } from '@/contexts/VoiceSessionContext';
import Link from '@/imago/routing/link';
import { useShown } from '@/imago/ui/frame/pane/shown';
import { describeCall } from '@/lib/ai/realtime/call-chrome';
import { isCallOnConversation } from '@/lib/ai/realtime/voice-binding';
import type { VoiceTarget } from '@/lib/ai/realtime/voice-target';

type RunningCallState = {
  /** The chats that show the running call's bar where the person can see it. */
  readonly shownIn: ReadonlySet<string>;
  /** How the chat the call is in names its agent, for the bar on other screens. */
  readonly assistantName: string | null;
  readonly report: (chat: string, shown: boolean) => void;
  readonly name: (assistantName: string) => void;
};

const useRunningCall = create<RunningCallState>((set) => ({
  shownIn: new Set(),
  assistantName: null,
  report: (chat, shown) =>
    set(({ shownIn }) => {
      if (shownIn.has(chat) === shown) return {};
      const next = new Set(shownIn);
      if (shown) next.add(chat);
      else next.delete(chat);
      return { shownIn: next };
    }),
  name: (assistantName) => set({ assistantName }),
}));

/**
 * The call's bar at the top of its own chat, which tells the rest of the app that the call can be
 * seen there.
 */
export function CallBarInChat({ conversationId, assistantName, className }: {
  readonly conversationId: string;
  readonly assistantName: string;
  readonly className?: string;
}) {
  const { target } = useVoiceSession();
  return isCallOnConversation(target, conversationId)
    ? <ReportingCallBar assistantName={assistantName} className={className} />
    : null;
}

function ReportingCallBar({ assistantName, className }: { readonly assistantName: string; readonly className?: string }) {
  const chat = useId();
  const shown = useShown();
  const report = useRunningCall((state) => state.report);
  const name = useRunningCall((state) => state.name);

  useEffect(() => name(assistantName), [name, assistantName]);
  // Before paint, so the bar for other screens never flashes as a call starts here.
  useLayoutEffect(() => {
    if (!shown) return;
    report(chat, true);
    return () => report(chat, false);
  }, [chat, report, shown]);

  return <div data-testid="voice-call-bar-column" className={className}><VoiceCallBar assistantName={assistantName} /></div>;
}

/** The chat the call is in: its agent's page, at that conversation. */
const chatAddress = ({ agentPageId, conversationId }: VoiceTarget): string | null =>
  agentPageId === undefined
    ? imagoConversationPath(conversationId)
    : `/p/${encodeURIComponent(agentPageId)}?conversationId=${encodeURIComponent(conversationId)}`;

/**
 * A running call on every screen that does not show its chat: mute, hang up and the way back.
 * There is no way to start a call here. Mounted once by the shell, so it also reports a call that
 * failed, wherever the person is by then.
 */
export function CallBarElsewhere() {
  const { status, error, failure, attached, target } = useVoiceSession();
  const shownInChat = useRunningCall((state) => state.shownIn.size > 0);
  const assistantName = useRunningCall((state) => state.assistantName) ?? 'your agent';

  const chrome = describeCall({ status, error, failure, attached, bound: target !== null });
  const failed = chrome.state === 'error' ? chrome.detail : null;
  useEffect(() => {
    if (failed !== null) toast.error(failed);
  }, [failed]);

  if (target === null || shownInChat) return null;
  const address = chatAddress(target);
  return (
    <section aria-label="Voice call" className="flex items-stretch border-b border-[var(--separator)] bg-primary/5">
      <VoiceCallBar assistantName={assistantName} className="min-w-0 flex-1 border-b-0 bg-transparent" />
      {address !== null && (
        <Link href={address} className="flex shrink-0 items-center px-3 text-xs font-medium text-primary hover:underline">
          Back to call
        </Link>
      )}
    </section>
  );
}
