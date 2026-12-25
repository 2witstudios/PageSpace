/**
 * One place for what the client forgets when a session ends or a different person signs in. A store that
 * keeps a person's data registers its reset here, and nothing else has to know the list.
 */
import { conversationState } from '@/lib/ai/core/conversation-state';
import { clearStoresIfUserChanged, lastStoredUserId, removeKeysWithPrefixes } from './clear-user-stores';

/** Persisted lists that name things. Removed by key too: a store this page never loaded has no reset to run. */
const LIST_KEYS = ['drive-storage', 'favorites-storage', 'pagespace:sidebar:selectedAgentData'] as const;
const TAB_KEYS = ['tabs-storage'] as const;
const TAB_PREFIXES = ['imago:tabs:'] as const;

const sessionResets = new Set<() => void>();
const personResets = new Set<() => void>();
const pagePersonResets = new Set<() => void>();
const namedListeners = new Set<() => void>();
/** Goes up whenever the session ends or its person changes. */
let turn = 0;
/** Who this page last showed. Kept when the session ends, to tell the same person coming back from another. */
let shownUserId: string | null = null;
/** Whose things this page holds in memory: whoever it was loaded for, then whoever the session named. Null until either is known. */
let heldForUserId: string | null = null;
/** Whether this page has held one person's things and is now another's. It stays so until the page is loaded anew. */
let hasChangedHands = false;
/** Whom the session itself named on this page. Null until it has, and once it ends. */
let namedUserId: string | null = null;
/** Whether the session has named anyone on this page, and who had signed in last in this browser when the page was loaded. */
let hasNamed = false;
const storedAtLoad = lastStoredUserId();
/** Who this page showed, for the page this browser tab loads next: signing in is a page load away. */
const SHOWN_USER_KEY = 'ps-shown-user-id';

const readShownUser = (): string | null => {
  try {
    return window.sessionStorage.getItem(SHOWN_USER_KEY);
  } catch {
    return null;
  }
};
const storeShownUser = (userId: string | null): void => {
  try {
    if (userId) window.sessionStorage.setItem(SHOWN_USER_KEY, userId);
    else window.sessionStorage.removeItem(SHOWN_USER_KEY);
  } catch {
    // Storage can be blocked or full; then this page still knows until it is reloaded.
  }
};

/** Runs whenever a session ends, a session that expired included. Answers a function that takes it back. */
export function onSessionEnd(reset: () => void): () => void {
  sessionResets.add(reset);
  return () => void sessionResets.delete(reset);
}

/**
 * Runs when someone else signs in to this page. For what is kept in this browser's storage: a page loaded for the new
 * person restores it too, so loading the page anew does not empty it. The same person finds it again after an expiry.
 * On a fresh page this comes after the first effects: a reset that empties what an effect filled must fill it again.
 */
export function onPersonChange(reset: () => void): () => void {
  personResets.add(reset);
  return () => void personResets.delete(reset);
}

/**
 * For what must stop before the page is loaded anew for someone else (`pageHasChangedHands`): a save that is waiting, a
 * question that would hold up the reload. What only lives in this page's memory needs no reset, as the reload empties it.
 * Not run for someone the page was loaded for: what is there then is what they typed before the session named them, even
 * when somebody else used this browser last.
 */
export function onPagePersonChange(reset: () => void): () => void {
  pagePersonResets.add(reset);
  return () => void pagePersonResets.delete(reset);
}

/** Whether what this page holds in memory can be someone else's than who uses it now, so it has to be loaded anew. */
export const pageHasChangedHands = (): boolean => hasChangedHands;

/**
 * Whether a page loaded for `viewerId` may not be shown here: what is in memory is someone else's, or the session named
 * someone else. Known without an effect, so nothing that reads that memory has to render to find out.
 */
export const pageIsSomeoneElses = (viewerId: string): boolean =>
  hasChangedHands || (namedUserId ?? heldForUserId ?? viewerId) !== viewerId;

/** Whom the session has named on this page. The auth store can hold somebody else before that, restored from storage. */
export const namedPersonId = (): string | null => namedUserId;

/**
 * Whether a request from a page loaded for `viewerId` still goes out as them: false once the session named someone else
 * here, or another browser tab signed someone else in. Until this page has named anyone, the person stored last can be
 * the one before them.
 */
export function pageIsStillFor(viewerId: string): boolean {
  if (namedUserId !== null && namedUserId !== viewerId) return false;
  const stored = lastStoredUserId();
  return stored === null || stored === viewerId || (!hasNamed && stored === storedAtLoad);
}

/**
 * Taken when something is written; the answer says, as it is sent, whether it still goes out as its writer: `viewerId`, or
 * whoever the session named, the auth store holds or this page showed. When none of them is known, it is refused once
 * anyone else may have signed in since.
 */
export function writerGuard(viewerId: string | null, restoredUserId: string | null): () => boolean {
  const writer = viewerId ?? namedUserId ?? restoredUserId ?? shownUserId;
  if (writer !== null) return () => pageIsStillFor(writer);
  const sameSession = sessionGuard();
  const stored = lastStoredUserId();
  return () => sameSession() && (stored === null || lastStoredUserId() === stored);
}

/** Runs each time the session names someone, the same person included. It comes before the auth store holds them. */
export function onPersonNamed(listener: () => void): () => void {
  namedListeners.add(listener);
  return () => void namedListeners.delete(listener);
}

/** One reset that throws must not stop the others, or the sign-out that called them. */
const runAll = (resets: ReadonlySet<() => void>) => {
  for (const reset of resets) {
    try {
      reset();
    } catch (error) {
      console.error('Failed to reset a store', error);
    }
  }
};

/** Does something that empties shared storage, then puts back what was stored under `keys`: it is another person's. */
const keepingStored = (keys: readonly string[], run: () => void) => {
  const values = keys.map((key) => {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  });
  run();
  keys.forEach((key, i) => {
    const value = values[i];
    try {
      if (value !== null) window.localStorage.setItem(key, value);
    } catch {
      // Storage can be blocked or full.
    }
  });
};

const removeFromStorage = (keys: readonly string[], prefixes: readonly string[] = []) => {
  try {
    if (typeof window === 'undefined') return;
    for (const key of keys) window.localStorage.removeItem(key);
    removeKeysWithPrefixes(window.localStorage, prefixes);
  } catch {
    // Storage can be blocked; then nothing was kept in it either.
  }
};

/** `restoredUserId` is who the auth store held, as for `noticePerson`: what stays open is theirs, so they are remembered. */
export function runSessionEnd(restoredUserId: string | null): void {
  turn += 1;
  // On the server this module is shared by every request.
  if (typeof window === 'undefined') return runAll(sessionResets);
  namedUserId = null;
  shownUserId ??= readShownUser() ?? restoredUserId;
  const stored = lastStoredUserId();
  if (shownUserId && stored !== null && stored !== shownUserId) {
    // Another browser tab signed someone else in since: what is stored is theirs, and they go on using it. This tab
    // forgets what it holds in memory, and remembers whom it showed, so the next sign-in here can still tell.
    keepingStored(LIST_KEYS, () => runAll(sessionResets));
    storeShownUser(shownUserId);
    return;
  }
  runAll(sessionResets);
  removeFromStorage(LIST_KEYS);
  if (!shownUserId) return;
  try {
    // Stored too, as signing in again loads the page anew.
    clearStoresIfUserChanged(shownUserId);
    storeShownUser(null);
  } catch {
    // Storage can be blocked or full; then this page still knows until it is reloaded.
  }
}

/**
 * For a page that knows its person before the session has named them, or stops showing them without ending it: a later
 * end or sign-in still knows who it was.
 */
export function rememberPerson(userId: string | null): void {
  if (typeof window === 'undefined') return;
  shownUserId ??= readShownUser() ?? userId;
  storeShownUser(shownUserId);
}

/**
 * For a page the server rendered for one person: what is typed in it is theirs, whoever the auth store still holds. Once
 * the session has named someone there is nothing left to remember.
 */
export function rememberPageViewer(viewerId: string, restoredUserId: string | null): void {
  if (typeof window === 'undefined' || namedUserId) return;
  heldForUserId ??= viewerId;
  if (heldForUserId !== viewerId) hasChangedHands = true;
  rememberPerson(restoredUserId ?? viewerId);
}

/**
 * `knownElsewhere`: another browser tab saw this person sign in first and emptied the cookies then. What the cookies hold
 * by now is the new person's own choice.
 */
export function runPersonChange(knownElsewhere = false, pageIsTheirs = false): void {
  turn += 1;
  // Here and not in the stores that keep them: a page that never loads those stores must forget them too.
  if (!knownElsewhere) {
    conversationState.setActiveAgentId(null);
    conversationState.setActiveConversationId(null);
  }
  runAll(personResets);
  if (!pageIsTheirs) runAll(pagePersonResets);
}

/**
 * Call before a person is written to the auth store, whichever request named them: resets the stores if they are new.
 * `restoredUserId` is who the auth store holds now, which after a page load is who it restored. What this browser tab
 * remembers wins over it: another tab can have stored someone else since, while what is open here is still the first person's.
 */
export function noticePerson(userId: string, restoredUserId: string | null): void {
  // On the server this module is shared by every request.
  if (typeof window === 'undefined') return;
  const heldFor = heldForUserId;
  const shown = heldFor !== null && heldFor !== userId ? heldFor : (shownUserId ?? readShownUser() ?? restoredUserId);
  const knownElsewhere = lastStoredUserId() === userId;
  let changed: boolean;
  try {
    changed = clearStoresIfUserChanged(userId, undefined, shown);
  } catch {
    // Storage can be blocked or full: what this page showed still tells.
    changed = shown !== null && shown !== userId;
  }
  if (heldFor !== null && heldFor !== userId) hasChangedHands = true;
  shownUserId = userId;
  heldForUserId = userId;
  namedUserId = userId;
  hasNamed = true;
  storeShownUser(null);
  if (changed) runPersonChange(knownElsewhere, heldFor === userId);
  runAll(namedListeners);
}

/** Signing out closes the open tabs too; an expired session keeps them for whoever comes back. */
export function forgetOpenTabs(): void {
  removeFromStorage(TAB_KEYS, TAB_PREFIXES);
}

/**
 * Call before a request; the answer says whether the session it was sent in is still the current one.
 * When it isn't, the response must not be written to a store.
 */
export function sessionGuard(): () => boolean {
  const startedIn = turn;
  return () => turn === startedIn;
}
