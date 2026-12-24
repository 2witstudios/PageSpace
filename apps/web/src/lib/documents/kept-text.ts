import { onPagePersonChange } from '@/lib/auth/session-end';

/** Page text that was not saved because someone else had signed in. `mayWrite` still says whether its writer is back. */
export type KeptText = {
  readonly text: string;
  readonly mayWrite: () => boolean;
  /** What the page held when this was written over it. */
  readonly base: string | null;
};

const kept = new Map<string, KeptText>();
onPagePersonChange(() => kept.clear());

/** For an editor that closes with text it may not save: it is there when the page opens again. */
export const keepText = (pageId: string, text: KeptText): void => void kept.set(pageId, text);
/** For an editor that saved newer text there: what was kept is not to come back over it. */
export const dropKeptText = (pageId: string): void => void kept.delete(pageId);
/**
 * Asked as a save sets out; call the answer with what was saved. Text kept while it was out is newer than it and stays,
 * unless it is the very text that was saved.
 */
export const keptTextBefore = (pageId: string): ((saved: string) => void) => {
  const before = kept.get(pageId);
  return (saved) => {
    const now = kept.get(pageId);
    if (now === before || now?.text === saved) kept.delete(pageId);
  };
};
/** Whether the page still holds what the text was written over, so that saving it replaces nothing newer. */
export const isWrittenOver = (text: KeptText, stored: string | null): boolean => (text.base ?? '') === (stored ?? '');
/** Only while the page is its writer's: an editor can close, and keep its text, after someone else was named here. */
export const peekKeptText = (pageId: string): KeptText | null => {
  const text = kept.get(pageId);
  return text?.mayWrite() ? text : null;
};
export const takeKeptText = (pageId: string): KeptText | null => {
  const text = peekKeptText(pageId);
  if (text) kept.delete(pageId);
  return text;
};
