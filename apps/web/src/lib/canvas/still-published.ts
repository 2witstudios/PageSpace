/**
 * What a page action says about the public site.
 *
 * Making a page private leaves its public page online: the answer names it (`stillPublished`) and
 * the person is offered to unpublish it. Moving pages to the trash takes them off the public site:
 * the answer says so (`unpublished`), and `stillPublished` names the ones that could not be taken off.
 * `siteUnchecked` says that not everything could be looked up or cleared.
 */

export interface StillPublishedPage {
  readonly pageId: string;
  readonly title: string;
  /** Whether the caller may unpublish it (unpublishing takes edit access). */
  readonly canUnpublish: boolean;
}

export type StillPublishedAction = 'private' | 'trash';

/** What a move to the trash did on the public site. */
export interface PublishedAfterAction {
  /** How many pages it took off. */
  readonly unpublished: number;
  /** The pages it could not take off, as far as the caller can open them. */
  readonly stillPublished: readonly StillPublishedPage[];
  /** Something could not be looked up or cleared, beyond the pages named. */
  readonly siteUnchecked: boolean;
}

/** The fields a trash answer adds; none when nothing was published. */
export const trashedSiteFields = ({ unpublished, stillPublished, siteUnchecked }: PublishedAfterAction): {
  unpublished?: true;
  siteUnchecked?: true;
  stillPublished?: readonly StillPublishedPage[];
} => ({ ...(unpublished > 0 && { unpublished: true as const }), ...(siteUnchecked && { siteUnchecked: true as const }), ...stillPublishedField(stillPublished) });

/** Whether an action's answer says it took pages off the public site. */
export const unpublishedOf = (body: unknown): boolean =>
  typeof body === 'object' && body !== null && (body as { readonly unpublished?: unknown }).unpublished === true;

/** Whether an action's answer says the public site could not be checked. */
export const siteUncheckedIn = (body: unknown): boolean =>
  typeof body === 'object' && body !== null && (body as { readonly siteUnchecked?: unknown }).siteUnchecked === true;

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

/** What an AI tool's trash result says about it, for the agent to pass on to the person; nothing when nothing was published. */
export const trashedSiteForAgent = ({ unpublished, stillPublished, siteUnchecked }: PublishedAfterAction): { publicSite?: string } => {
  const parts = [
    ...(unpublished > 0
      ? ['The published copy was taken off the public site. Restoring from the trash does not publish it again.']
      : []),
    ...(stillPublished.length > 0
      ? [`Could not be taken off the public site: ${namesOf(stillPublished)}. To try again, restore and move to the trash again.`]
      : []),
    ...(siteUnchecked ? ['Could not check the whole public site, so something in the trash may still be on it.'] : []),
  ];
  return parts.length === 0 ? {} : { publicSite: `Tell the person: ${parts.join(' ')}` };
};
