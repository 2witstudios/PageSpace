'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { useRenderedMessages } from '@/imago/retained/hooks/useRenderedMessages';
import { buttonClass } from '../../components/button/button-class';
import { AgentOrb } from '../../metal/agent-orb/agent-orb';
import type { UiState } from '../../store/state';
import { useUiState } from '../../store/store';
import { dispatch, transactions } from '../../store/transactions';
import { progressOf } from '../first-conversation/first-conversation';
import { useFirstConversation } from '../first-conversation/use-first-conversation';

const barClass = 'mx-2 flex flex-none flex-wrap items-center gap-2 px-1 text-sm text-ink-muted';
const nameClass = 'min-w-0 flex-1 truncate font-medium text-ink';

/** What the bar puts in the composer once the tour is over; the person sends it, or writes their own. */
export const KEEP_GOING = 'What should I know about building agents here?';

const selectToured = (state: UiState) => state.resources.toured;

/**
 * Above the composer in the person's first conversation, and nowhere else: a way out from the
 * start, and once an agent is made, the way to see it. When Imago has taught its last habit the
 * first run is finished by itself, and the bar goes.
 */
export function FirstBar({ conversationId, agentId }: { readonly conversationId: string | null; readonly agentId: string | null }): ReactNode {
  const { state, finish } = useFirstConversation();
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
  if (!shown || over) return null;
  if (agent === null || replying) {
    return (
      <div className={barClass} data-first-bar="">
        <button type="button" className={`${buttonClass('ghost')} ml-auto`} onClick={finish}>Skip and look around</button>
      </div>
    );
  }
  return (
    <div className={barClass} data-first-bar="">
      <AgentOrb agentId={agent.id} size="tile" />
      <span className={nameClass}>{agent.title}</span>
      {toured ? (
        <button type="button" className={buttonClass('secondary')} onClick={() => dispatch(transactions.setChatDraft, KEEP_GOING)}>Keep going</button>
      ) : null}
      <button
        type="button"
        className={buttonClass(toured ? 'ghost' : 'primary')}
        onClick={() => dispatch(transactions.startTour, { agent: { id: agent.id, driveId: agent.driveId } })}
      >
        {toured ? 'Show me again' : 'See your agent'}
      </button>
      <button type="button" className={buttonClass('ghost')} onClick={finish}>I’m done here</button>
    </div>
  );
}
