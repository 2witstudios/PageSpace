import { useAuthStore } from '@/stores/useAuthStore';
import { currentPersonId } from '@/lib/auth/current-person';
import { namedPersonId, onPagePersonChange } from '@/lib/auth/session-end';
import { shouldPersist } from './draft';
import { deleteDraft, fetchDraft, markSent, saveDraft, storeUnsent } from './draft.io';

/**
 * Unsent text whose field went away before the session named its owner. It waits in this page's memory, for the field to
 * come back or for the session to name them; then it goes to their account.
 */
export type LeftDraft = {
  readonly owner: string;
  readonly key: string;
  readonly text: string;
  /** What the field held before the first edit that did not go out: all the account can still hold from this field. */
  readonly before: string;
};

const left = new Map<string, LeftDraft>();
const idOf = (owner: string, key: string) => `${owner}\n${key}`;

/** The other person's now: what is still waiting was not theirs. */
onPagePersonChange(() => left.clear());

const send = async ({ owner, key, text, before }: LeftDraft): Promise<void> => {
  storeUnsent(owner, key, text);
  if (shouldPersist(text)) {
    markSent(owner, key);
    await saveDraft(key, text);
    return;
  }
  // Emptied: only the text it held goes. Whatever else is in the account was written on another device, and so may be
  // what could not be read.
  const account = await fetchDraft(key);
  if (account && account === before && currentPersonId() === owner) await deleteDraft(key);
};

let stop: (() => void) | null = null;

const sendAllOfCurrent = (): void => {
  const person = currentPersonId();
  for (const [id, draft] of left) {
    if (draft.owner !== person) continue;
    left.delete(id);
    void send(draft);
  }
  if (left.size === 0) {
    stop?.();
    stop = null;
  }
};

export const leaveDraft = (draft: LeftDraft): void => {
  const named = namedPersonId();
  if (named !== null && named !== draft.owner) return;
  left.set(idOf(draft.owner, draft.key), draft);
  stop ??= useAuthStore.subscribe(sendAllOfCurrent);
  sendAllOfCurrent();
};

export const peekLeftDraft = (owner: string, key: string): LeftDraft | null => left.get(idOf(owner, key)) ?? null;

export const takeLeftDraft = (owner: string, key: string): LeftDraft | null => {
  const draft = peekLeftDraft(owner, key);
  left.delete(idOf(owner, key));
  return draft;
};
