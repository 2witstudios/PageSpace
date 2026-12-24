'use client';

import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { useRenderedMessages } from '@/imago/retained/hooks/useRenderedMessages';
import { Button } from '@/components/ui/button';
import { AgentOrb } from '../../metal/agent-orb/agent-orb';
import type { UiState } from '../../store/state';
import { getUiState, useUiState } from '../../store/store';
import { dispatch, transactions } from '../../store/transactions';
import { progressOf } from '../first-conversation/first-conversation';
import { useFirstConversation } from '../first-conversation/use-first-conversation';

const barClass = 'mx-2 flex flex-none flex-wrap items-center gap-2 px-1 text-sm text-ink-muted';
/** Too narrow for the name and the buttons both, the buttons go to a line of their own. */
const whoClass = 'flex min-w-hello-agent flex-1 items-center gap-2';
const nameClass = 'min-w-0 truncate font-medium text-ink';
const actionsClass = 'ml-auto flex flex-none items-center gap-2';

/** What the bar puts in the composer once the tour is over; the person sends it, or writes their own. */
export const KEEP_GOING = 'What should I know about building agents here?';

const selectEmpty = (state: UiState) => state.resources.chatDraft === '';
const selectToured = (state: UiState) => state.resources.toured;

/**
 * Above the composer in the person's first conversation, and nowhere else: a way out from the
 * start, and once an agent is made, the way to see it. When Imago has taught its last habit the
 * first run is finished by itself, and the bar goes.
 */
export function FirstBar({ conversationId, agentId, onShown }: {
  readonly conversationId: string | null;
  readonly agentId: string | null;
  /** The first conversation is on screen, its composer with it. */
  readonly onShown?: () => void;
}): ReactNode {
  const { state, finish: end } = useFirstConversation();
  const composerEmpty = useUiState(selectEmpty);
  // It stays the open conversation once it is no longer anyone's first: a newer chat must not take its place.
  const finish = useCallback(() => {
    if (conversationId !== null && getUiState().resources.chatConversationId !== conversationId) dispatch(transactions.openConversation, conversationId);
    end();
  }, [conversationId, end]);
  const toured = useUiState(selectToured);
  const rendered = useRenderedMessages(agentId ?? '', conversationId);
  const shown = state.status === 'open' && conversationId !== null && state.conversationId === conversationId;
  const replying = rendered.some((entry) => entry.mode === 'streaming');
  const { agent, taught } = progressOf(rendered.map((entry) => entry.message));
  const over = shown && taught && !replying;
  const finished = useRef(false);
  useEffect(() => {
    if (!over || finished.current) return;
    finished.current = true;
    finish();
  }, [over, finish]);
  const told = useRef(false);
  useEffect(() => {
    if (!shown || told.current) return;
    told.current = true;
    onShown?.();
  }, [shown, onShown]);
  if (!shown || over) return null;
  if (agent === null || replying) {
    return (
      <div className={barClass} data-first-bar="">
        <Button size="sm" variant="ghost" className="ml-auto" onClick={finish}>Skip and look around</Button>
      </div>
    );
  }
  return (
    <div className={barClass} data-first-bar="">
      <span className={whoClass}>
        <AgentOrb agentId={agent.id} size="tile" />
        <span className={nameClass}>{agent.title}</span>
      </span>
      <span className={actionsClass}>
      {toured && composerEmpty ? (
        <Button size="sm" variant="outline" onClick={() => dispatch(transactions.setChatDraft, KEEP_GOING)}>Keep going</Button>
      ) : null}
      <Button
        size="sm"
        variant={toured ? 'ghost' : 'default'}
        onClick={() => dispatch(transactions.startTour, { agent: { id: agent.id, driveId: agent.driveId } })}
      >
        {toured ? 'Show me again' : 'See your agent'}
      </Button>
      <Button size="sm" variant="ghost" onClick={finish}>I’m done here</Button>
      </span>
    </div>
  );
}
