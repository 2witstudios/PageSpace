import { useDirtyStore } from '@/imago/retained/stores/useDirtyStore';
import { useDocumentManagerStore, type DocumentState } from '@/imago/retained/stores/useDocumentManagerStore';

/** Elements that end a line when a document is read as plain text. */
const BLOCKS = 'p, div, h1, h2, h3, h4, h5, h6, li, tr, pre, blockquote';

const plainText = (html: string): string => {
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  for (const br of body.querySelectorAll('br')) br.replaceWith('\n');
  for (const block of body.querySelectorAll(BLOCKS)) block.append('\n');
  return (body.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
};

/**
 * A document's text as its author would want it back: the source of code and canvas pages, the
 * words of a written one. Null for a sheet, whose stored form is of no use pasted elsewhere.
 */
export const copyableText = ({ content, contentMode }: Pick<DocumentState, 'content' | 'contentMode'>, pageType: string | null): string | null => {
  if (pageType === 'SHEET') return null;
  return contentMode === 'markdown' || pageType === 'CODE' || pageType === 'CANVAS' ? content : plainText(content);
};

/** The pages holding text the server does not have. */
export const unsavedPageIds = (): readonly string[] =>
  [...useDocumentManagerStore.getState().documents.values()].filter((document) => document.isDirty).map((document) => document.id);

/** The page's document if it holds unsaved text. */
export const unsavedDocument = (pageId: string): DocumentState | null => {
  const document = useDocumentManagerStore.getState().documents.get(pageId);
  return document?.isDirty === true ? document : null;
};

/** Lets go of a page's document, and of the save it was about to make. */
export const discardDocument = (pageId: string): void => {
  const store = useDocumentManagerStore.getState();
  clearTimeout(store.documents.get(pageId)?.saveTimeout);
  store.clearDocument(pageId);
  useDirtyStore.getState().clearDirty(pageId);
};
