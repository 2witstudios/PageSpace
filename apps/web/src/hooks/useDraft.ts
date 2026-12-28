'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { currentPersonId, useCurrentPersonId } from '@/lib/auth/current-person';
import { lastStoredUserId } from '@/lib/auth/clear-user-stores';
import { usePageViewerId } from '@/imago/lib/auth/reload-for-new-person';
import { useAuthStore } from '@/stores/useAuthStore';
import { mergeDrafts, shouldPersist } from '@/lib/draft/draft';
import { readLocal, isUnsent, markSent, storeUnsent, fetchDraft, saveDraft, deleteDraft } from '@/lib/draft/draft.io';
import { leaveDraft, peekLeftDraft, takeLeftDraft } from '@/lib/draft/left-drafts';

const DEBOUNCE_MS = 400;

/**
 * Unsent text for one place, kept per person: under their own key in this browser, and in their account. Once another
 * browser tab signs someone else in, what is typed here stays in this page only. Requests would go out as the new person.
 */
export const useDraft = (contextKey: string) => {
  const viewer = usePageViewerId();
  const shown = useAuthStore((state) => state.user?.id ?? null);
  // Whom the page was loaded for is known at once; the auth store may name nobody until the session has been asked.
  const person = viewer ?? shown;
  const signedIn = useCurrentPersonId() === person;
  const [value, setValue] = useState<string>(() =>
    contextKey && person ? (peekLeftDraft(person, contextKey)?.text ?? readLocal(person, contextKey)) : '',
  );
  // The latest draft, for updaters and the server merge. Written only in effects and handlers.
  const valueRef = useRef(value);
  // How often the user typed or cleared under the current key: a server read that lands after
  // an edit is stale and must not put sent text back.
  const editsRef = useRef(0);
  // While an edit has not gone out to the owner's account: what the field held before the first such edit.
  // `stored`: it is from an earlier page. The account can hold newer text by now, so that is asked first.
  const unsentRef = useRef<{ before: string; stored?: true } | null>(null);
  const keyRef = useRef(contextKey);
  // Whose text the field holds. Null until someone is known; it stays when the session expires.
  const ownerRef = useRef<string | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const show = useCallback((v: string) => {
    valueRef.current = v;
    setValue(v);
  }, []);

  /** Stores the field's unsent text for its owner, here and in their account, unless someone else has signed in since. */
  const keep = useCallback((key: string) => {
    clearTimeout(debounceRef.current);
    const owner = ownerRef.current;
    const v = valueRef.current;
    const stored = lastStoredUserId();
    // Somebody else used this browser last. This may be their successor's page: it waits here until the session tells.
    if (!owner || (stored !== null && stored !== owner)) return;
    storeUnsent(owner, key, v);
    const asOwner = (send: () => void) => {
      if (currentPersonId() !== owner) return;
      unsentRef.current = null;
      markSent(owner, key);
      send();
    };
    if (shouldPersist(v)) debounceRef.current = setTimeout(() => asOwner(() => void saveDraft(key, v)), DEBOUNCE_MS);
    else asOwner(() => void deleteDraft(key));
  }, []);

  // On mount, a key change, or another person: show what this browser keeps for them.
  useEffect(() => {
    if (keyRef.current !== contextKey) {
      keyRef.current = contextKey;
      editsRef.current = 0;
      unsentRef.current = null;
      if (contextKey) show('');
    }
    if (!contextKey || !person) return;
    // Typed before anyone was known: it is this person's, so keep it.
    const typedFirst = ownerRef.current === null && editsRef.current > 0;
    ownerRef.current = person;
    if (typedFirst) {
      keep(contextKey);
    } else {
      const left = takeLeftDraft(person, contextKey);
      const text = left?.text ?? readLocal(person, contextKey);
      unsentRef.current = left ?? (text && isUnsent(person, contextKey) ? { before: '', stored: true } : null);
      editsRef.current = unsentRef.current ? 1 : 0;
      show(text);
    }
    return () => {
      // What came from storage is still there, for the next page.
      if (!unsentRef.current || unsentRef.current.stored) return;
      clearTimeout(debounceRef.current);
      leaveDraft({ owner: person, key: contextKey, text: valueRef.current, before: unsentRef.current.before });
    };
  }, [contextKey, person, keep, show]);

  // Then their account, for what they wrote on another device, as soon as the session names them. What is already in
  // the field wins. A read for a key or person this hook has moved off, or one that lands after an edit, is dropped.
  useEffect(() => {
    if (!contextKey || !person || !signedIn) return;
    const unsent = unsentRef.current;
    if (unsent && !unsent.stored && shouldPersist(valueRef.current)) return keep(contextKey);
    if (!unsent && editsRef.current > 0) return;
    const editsBefore = editsRef.current;
    let current = true;
    fetchDraft(contextKey).then((server) => {
      if (!current || editsRef.current !== editsBefore || currentPersonId() !== person) return;
      // Not read: the account may hold newer text than this browser does. Both stay as they are, for the next read.
      if (server === undefined) return;
      if (unsent?.stored && !server) return keep(contextKey);
      unsentRef.current = null;
      if (unsent?.stored) markSent(person, contextKey);
      if (!server) return;
      // Emptied before they were named: only the text it held goes from the account.
      if (unsent && !unsent.stored && server === unsent.before) {
        void deleteDraft(contextKey);
        return;
      }
      show(mergeDrafts(valueRef.current, server));
    });
    return () => {
      current = false;
    };
  }, [contextKey, person, signedIn, keep, show]);

  const edit = useCallback((v: string) => {
    editsRef.current += 1;
    unsentRef.current = { before: unsentRef.current?.before ?? valueRef.current };
    show(v);
    keep(contextKey);
  }, [contextKey, keep, show]);

  const setDraft = useCallback(
    (next: string | ((current: string) => string)) => {
      if (!contextKey) return;
      const textFrom = (current: string) => (typeof next === 'function' ? next(current) : next);
      if (keyRef.current === contextKey) return edit(textFrom(valueRef.current));
      // Late (a send that failed after the field moved on): it is that place's text, not this field's.
      const owner = ownerRef.current;
      if (!owner) return;
      const before = peekLeftDraft(owner, contextKey)?.text ?? readLocal(owner, contextKey);
      leaveDraft({ owner, key: contextKey, text: textFrom(before), before });
    },
    [contextKey, edit],
  );

  const clearDraft = useCallback(() => {
    if (contextKey) edit('');
  }, [contextKey, edit]);

  return { draft: value, setDraft, clearDraft };
};
