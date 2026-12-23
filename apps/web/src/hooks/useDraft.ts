'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { onPersonChange } from '@/lib/auth/session-end';
import { mergeDrafts, shouldPersist } from '@/lib/draft/draft';
import {
  readLocal,
  writeLocal,
  removeLocal,
  fetchDraft,
  saveDraft,
  deleteDraft,
} from '@/lib/draft/draft.io';

const DEBOUNCE_MS = 400;

export const useDraft = (contextKey: string) => {
  const [value, setValue] = useState<string>(() =>
    contextKey ? readLocal(contextKey) : '',
  );
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Goes up when someone else signs in: what was typed is not theirs, and must not be saved for them.
  const [person, setPerson] = useState(0);
  useEffect(() => onPersonChange(() => {
    clearTimeout(debounceRef.current);
    setPerson((n) => n + 1);
  }), []);

  // On mount (or key change): fetch from server for cross-device restore.
  // localStorage value wins if already present; server fills the gap otherwise.
  // An answer for a key or a person this hook has moved off is dropped.
  useEffect(() => {
    if (!contextKey) return;
    setValue(readLocal(contextKey));
    let current = true;
    fetchDraft(contextKey).then((server) => {
      if (server && current) setValue((local: string) => mergeDrafts(local, server));
    });
    return () => {
      current = false;
    };
  }, [contextKey, person]);

  const setDraft = useCallback(
    (v: string) => {
      if (!contextKey) return;
      setValue(v);
      writeLocal(contextKey, v);
      clearTimeout(debounceRef.current);
      if (shouldPersist(v)) {
        debounceRef.current = setTimeout(() => saveDraft(contextKey, v), DEBOUNCE_MS);
      } else {
        deleteDraft(contextKey);
      }
    },
    [contextKey],
  );

  const clearDraft = useCallback(() => {
    if (!contextKey) return;
    clearTimeout(debounceRef.current);
    setValue('');
    removeLocal(contextKey);
    deleteDraft(contextKey);
  }, [contextKey]);

  return { draft: value, setDraft, clearDraft };
};
