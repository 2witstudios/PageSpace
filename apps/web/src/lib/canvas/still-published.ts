/**
 * What a page action says about a page that stays published after it.
 *
 * Making a page private, or moving it to the trash, leaves its public page online. The action's
 * answer names the pages this is true of (`stillPublished`), and the person is offered to
 * unpublish them. Nothing is unpublished unless they ask for it.
 */

export interface StillPublishedPage {
  readonly pageId: string;
  readonly title: string;
  /** Whether the caller may unpublish it (unpublishing takes edit access). */
  readonly canUnpublish: boolean;
}

export type StillPublishedAction = 'private' | 'trash';

/** The answer's extra field; absent when no page is still published. */
export const stillPublishedField = (
  found: readonly StillPublishedPage[],
): { stillPublished?: readonly StillPublishedPage[] } => (found.length === 0 ? {} : { stillPublished: found });

/** The pages an action's answer says are still published; none for any other answer. */
export const stillPublishedOf = (body: unknown): StillPublishedPage[] => {
  if (typeof body !== 'object' || body === null) return [];
  const { stillPublished } = body as { readonly stillPublished?: unknown };
  if (!Array.isArray(stillPublished)) return [];
  return (stillPublished as unknown[]).flatMap((item) => {
    if (typeof item !== 'object' || item === null) return [];
    const { pageId, title, canUnpublish } = item as Record<string, unknown>;
    return typeof pageId === 'string' && typeof title === 'string'
      ? [{ pageId, title, canUnpublish: canUnpublish === true }]
      : [];
  });
};

const NAMED = 3;

/** “A”, “B”, “C” and 2 more */
export const namesOf = (found: readonly StillPublishedPage[]): string => {
  const names = found.slice(0, NAMED).map(({ title }) => `“${title}”`).join(', ');
  return found.length > NAMED ? `${names} and ${found.length - NAMED} more` : names;
};

/** One sentence for an answer that is read as text (an API message, an AI tool's result); '' for no pages. */
export const stillPublishedSentence = (found: readonly StillPublishedPage[]): string => {
  if (found.length === 0) return '';
  return found.length === 1
    ? ` ${namesOf(found)} is still published and stays on the public site until it is unpublished.`
    : ` ${found.length} of these pages are still published and stay on the public site until they are unpublished: ${namesOf(found)}.`;
};

/** What an AI tool's result says about it, for the agent to pass on to the person; nothing for no pages. */
export const stillPublishedForAgent = (
  found: readonly StillPublishedPage[],
): { stillPublished?: string } =>
  found.length === 0
    ? {}
    : {
        stillPublished:
          `Tell the person:${stillPublishedSentence(found)} ` +
          "To take a page offline they can restore it, unpublish it from the page's menu, and move it to the trash again.",
      };
