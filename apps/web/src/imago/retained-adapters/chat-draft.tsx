'use client';

import { createContext, useCallback, useContext, useEffect, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { getUiState, useUiState } from '@/imago/ui/store/store';
import { dispatch, transactions } from '@/imago/ui/store/transactions';
import { useIsPageOutdated } from '@/lib/ai/shared/page-outdated';
import { useCurrentPersonId } from '@/lib/auth/current-person';
import { readLocal, removeLocal, writeLocal } from '@/lib/draft/draft.io';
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

/**
 * This draft lives in memory, and an outdated page asks the person to reload. So from then on the draft is also kept in
 * this browser, under their own key, and the next page takes it back into its composer.
 */
export function useKeepDraftOverReload(agentId: string | null): void {
  const isIsolated = useContext(IsolatedDraft) !== null;
  const [draft, setDraft] = useRetainedChatDraft();
  const person = useCurrentPersonId();
  const isPageOutdated = useIsPageOutdated();
  // The shell has one draft for every chat it shows; an agent page has its own.
  const key = isIsolated ? `reload:agent:${agentId ?? ''}` : 'reload:chat';
  useEffect(() => {
    if (!person || isPageOutdated) return;
    const kept = readLocal(person, key);
    if (kept === '') return;
    removeLocal(person, key);
    setDraft(current => current === '' ? kept : `${current}\n\n${kept}`);
  }, [person, isPageOutdated, key, setDraft]);
  useEffect(() => {
    if (!person || !isPageOutdated) return;
    try {
      if (draft === '') removeLocal(person, key);
      else writeLocal(person, key, draft);
    } catch {
      // Storage is full or blocked: the composer still holds it, to copy.
    }
  }, [person, isPageOutdated, key, draft]);
}
