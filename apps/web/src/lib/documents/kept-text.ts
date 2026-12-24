import { onPagePersonChange } from '@/lib/auth/session-end';

/** Page text that was not saved because someone else had signed in. `mayWrite` still says whether its writer is back. */
export type KeptText = { readonly text: string; readonly mayWrite: () => boolean };

const kept = new Map<string, KeptText>();
onPagePersonChange(() => kept.clear());

/** For an editor that closes with text it may not save: it is there when the page opens again. */
export const keepText = (pageId: string, text: KeptText): void => void kept.set(pageId, text);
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
