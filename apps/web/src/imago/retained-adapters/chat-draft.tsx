'use client';

import { createContext, useCallback, useContext, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { getUiState, useUiState } from '@/imago/ui/store/store';
import { dispatch, transactions } from '@/imago/ui/store/transactions';
import { ChatAttachmentsProvider } from './chat-attachments';

type ChatDraft = readonly [string, Dispatch<SetStateAction<string>>];
const IsolatedDraft = createContext<ChatDraft | null>(null);

/** The agent page owns a composer across tab changes and its blank-to-live transition. */
export function IsolatedChatComposer({ children }: { children: ReactNode }) {
  const draft = useState('');
  return <IsolatedDraft.Provider value={draft}>
    <ChatAttachmentsProvider>{children}</ChatAttachmentsProvider>
  </IsolatedDraft.Provider>;
}

export function useRetainedChatDraft(enabled = true): ChatDraft {
  const isolatedDraft = useContext(IsolatedDraft);
  const shellDraft = useUiState(state => enabled && !isolatedDraft ? state.resources.chatDraft : '');
  const setShellDraft = useCallback<Dispatch<SetStateAction<string>>>(next => {
    dispatch(transactions.setChatDraft, typeof next === 'function' ? next(getUiState().resources.chatDraft) : next);
  }, []);
  return isolatedDraft ?? [shellDraft, setShellDraft];
}
