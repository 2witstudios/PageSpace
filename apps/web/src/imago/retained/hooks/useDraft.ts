'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { currentPersonId } from '@/lib/auth/current-person';
import { lastStoredUserId } from '@/lib/auth/clear-user-stores';
import { usePageViewerId } from '@/imago/lib/auth/reload-for-new-person';
import { useAuthStore } from '@/stores/useAuthStore';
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

/**
 * Unsent text for one place, kept per person: under their own key in this browser, and in their account. Once another
 * browser tab signs someone else in, what is typed here stays in this field only. Requests would go out as the new person.
 */
export const useDraft = (contextKey: string) => {
  const viewer = usePageViewerId();
  const shown = useAuthStore((state) => state.user?.id ?? null);
  // Whom the page was loaded for is known at once; the auth store may name nobody until the session has been asked.
  const person = viewer ?? shown;
  const [value, setValue] = useState<string>(() =>
    contextKey && person ? readLocal(person, contextKey) : '',
  );
  // The latest draft, for updaters and the server merge. Written only in effects and handlers.
  const valueRef = useRef(value);
  // Set once the user types or clears under the current key: a server read that lands after
  // that is stale and must not put sent text back.
  const editedRef = useRef(false);
  // Set while an edit has not gone out to the owner's account.
  const unsentRef = useRef(false);
  const keyRef = useRef(contextKey);
  // Whose text the field holds. Null until the session has named someone; it stays when the session expires.
  const ownerRef = useRef<string | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const show = useCallback((v: string) => {
    valueRef.current = v;
    setValue(v);
  }, []);

  /** Stores `v` for the field's owner, here and in their account, unless someone else has signed in since. */
  const keep = useCallback((key: string, v: string) => {
    clearTimeout(debounceRef.current);
    const owner = ownerRef.current;
    const stored = lastStoredUserId();
    if (!owner || (stored !== null && stored !== owner)) return;
    if (v) writeLocal(owner, key, v);
    else removeLocal(owner, key);
    // Asked again when the request goes out: this can outlive the field.
    unsentRef.current = true;
    const asOwner = (send: () => void) => {
      if (currentPersonId() !== owner) return;
      unsentRef.current = false;
      send();
    };
    if (shouldPersist(v)) debounceRef.current = setTimeout(() => asOwner(() => void saveDraft(key, v)), DEBOUNCE_MS);
    else asOwner(() => void deleteDraft(key));
  }, []);

  // On mount, a key change, or another person: show what this browser keeps for them.
  useEffect(() => {
    if (keyRef.current !== contextKey) {
      keyRef.current = contextKey;
      editedRef.current = false;
      unsentRef.current = false;
      if (contextKey) show('');
    }
    if (!contextKey || !person) return;
    // Typed before anyone was named: it is this person's, so keep it.
    const typedFirst = ownerRef.current === null && editedRef.current;
    ownerRef.current = person;
    if (typedFirst) {
      keep(contextKey, valueRef.current);
      return;
    }
    editedRef.current = false;
    unsentRef.current = false;
    show(readLocal(person, contextKey));
  }, [contextKey, person, keep, show]);

  // Then their account, for what they wrote on another device, as soon as the session names them. What is already in
  // the field wins. A read for a key or person this hook has moved off, or one that lands after an edit, is dropped.
  useEffect(() => {
    if (!contextKey || !person || currentPersonId() !== person) return;
    if (unsentRef.current) keep(contextKey, valueRef.current);
    if (editedRef.current) return;
    let current = true;
    fetchDraft(contextKey).then((server) => {
      if (!server || !current || editedRef.current) return;
      show(mergeDrafts(valueRef.current, server));
    });
    return () => {
      current = false;
    };
  }, [contextKey, person, shown, keep, show]);

  const setDraft = useCallback(
    (next: string | ((current: string) => string)) => {
      if (!contextKey) return;
      const v = typeof next === 'function' ? next(valueRef.current) : next;
      editedRef.current = true;
      show(v);
      keep(contextKey, v);
    },
    [contextKey, keep, show],
  );

  const clearDraft = useCallback(() => {
    if (!contextKey) return;
    editedRef.current = true;
    show('');
    keep(contextKey, '');
  }, [contextKey, keep, show]);

  return { draft: value, setDraft, clearDraft };
};
